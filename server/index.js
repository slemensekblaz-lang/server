require('dotenv').config();
const express = require('express');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const fetch = require('node-fetch');
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);

const app = express();
const PORT = process.env.PORT || 3001;

app.use(cors({ origin: process.env.FRONTEND_URL || '*' }));

// Raw body needed for Stripe webhooks
app.use('/webhook', express.raw({ type: 'application/json' }));
app.use(express.json());

// -----------------------------------------------
// In-memory user store (replace with a real DB
// like PostgreSQL or MongoDB in production)
// -----------------------------------------------
const users = new Map();
// Format: { email, passwordHash, stripeCustomerId, subscriptionStatus, subscriptionEnd }

// -----------------------------------------------
// Helpers
// -----------------------------------------------
function generateToken(email) {
  return jwt.sign({ email }, process.env.JWT_SECRET, { expiresIn: '7d' });
}

function authMiddleware(req, res, next) {
  const header = req.headers.authorization;
  if (!header) return res.status(401).json({ error: 'No token provided' });
  try {
    const token = header.replace('Bearer ', '');
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    req.userEmail = decoded.email;
    next();
  } catch {
    res.status(401).json({ error: 'Invalid or expired token' });
  }
}

function subscriptionMiddleware(req, res, next) {
  const user = users.get(req.userEmail);
  if (!user) return res.status(401).json({ error: 'User not found' });
  if (user.subscriptionStatus !== 'active') {
    return res.status(403).json({ error: 'No active subscription', code: 'NO_SUB' });
  }
  next();
}

// -----------------------------------------------
// Auth routes
// -----------------------------------------------
app.post('/auth/register', async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return res.status(400).json({ error: 'Email and password required' });
  if (users.has(email)) return res.status(409).json({ error: 'Account already exists' });
  if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });

  const passwordHash = await bcrypt.hash(password, 10);

  // Create Stripe customer
  let stripeCustomerId = null;
  try {
    const customer = await stripe.customers.create({ email });
    stripeCustomerId = customer.id;
  } catch (e) {
    console.warn('Stripe customer creation failed:', e.message);
  }

  users.set(email, { email, passwordHash, stripeCustomerId, subscriptionStatus: 'inactive' });
  const token = generateToken(email);
  res.json({ token, email, subscriptionStatus: 'inactive' });
});

app.post('/auth/login', async (req, res) => {
  const { email, password } = req.body;
  const user = users.get(email);
  if (!user) return res.status(401).json({ error: 'Invalid email or password' });

  const valid = await bcrypt.compare(password, user.passwordHash);
  if (!valid) return res.status(401).json({ error: 'Invalid email or password' });

  const token = generateToken(email);
  res.json({ token, email, subscriptionStatus: user.subscriptionStatus });
});

app.get('/auth/me', authMiddleware, (req, res) => {
  const user = users.get(req.userEmail);
  if (!user) return res.status(404).json({ error: 'User not found' });
  res.json({ email: user.email, subscriptionStatus: user.subscriptionStatus });
});

// -----------------------------------------------
// Stripe — create checkout session
// -----------------------------------------------
app.post('/billing/checkout', authMiddleware, async (req, res) => {
  const user = users.get(req.userEmail);
  try {
    const session = await stripe.checkout.sessions.create({
      customer: user.stripeCustomerId,
      payment_method_types: ['card'],
      line_items: [{ price: process.env.STRIPE_PRICE_ID, quantity: 1 }],
      mode: 'subscription',
      success_url: `${process.env.FRONTEND_URL}?subscribed=true`,
      cancel_url: `${process.env.FRONTEND_URL}?cancelled=true`,
    });
    res.json({ url: session.url });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Stripe — customer portal (manage/cancel)
app.post('/billing/portal', authMiddleware, async (req, res) => {
  const user = users.get(req.userEmail);
  try {
    const session = await stripe.billingPortal.sessions.create({
      customer: user.stripeCustomerId,
      return_url: process.env.FRONTEND_URL,
    });
    res.json({ url: session.url });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// -----------------------------------------------
// Stripe webhook — keep subscription status in sync
// -----------------------------------------------
app.post('/webhook', (req, res) => {
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], process.env.STRIPE_WEBHOOK_SECRET);
  } catch (e) {
    return res.status(400).send(`Webhook error: ${e.message}`);
  }

  const getEmail = async (customerId) => {
    for (const [email, user] of users.entries()) {
      if (user.stripeCustomerId === customerId) return email;
    }
    return null;
  };

  (async () => {
    const customerId = event.data.object.customer;
    const email = await getEmail(customerId);
    if (!email) return;
    const user = users.get(email);

    if (event.type === 'customer.subscription.created' || event.type === 'customer.subscription.updated') {
      user.subscriptionStatus = event.data.object.status === 'active' ? 'active' : 'inactive';
    } else if (event.type === 'customer.subscription.deleted') {
      user.subscriptionStatus = 'inactive';
    }
    users.set(email, user);
  })();

  res.json({ received: true });
});

// -----------------------------------------------
// AI proxy — Gemini 2.0 Flash (your key, hidden)
// -----------------------------------------------
app.post('/generate', authMiddleware, subscriptionMiddleware, async (req, res) => {
  const { prompt, appType, style, complexity } = req.body;
  if (!prompt) return res.status(400).json({ error: 'Prompt is required' });

  const styleDesc = {
    minimal: 'minimal, clean, white/light UI',
    modern: 'modern colorful UI with vibrant accents',
    dark: 'dark themed UI with dark backgrounds and light text'
  }[style] || 'clean UI';

  const complexDesc = {
    simple: 'core features only, keep it concise',
    full: 'well-rounded with good UX, error handling, and polish',
    advanced: 'feature-rich, robust logic, and professional polish'
  }[complexity] || 'well-rounded';

  const sysPrompt = appType === 'web'
    ? 'You are an expert web developer. Generate a complete, single-file HTML web app. Output ONLY valid HTML starting with <!DOCTYPE html> — no explanation, no markdown fences. All CSS and JS must be inside the HTML file. Make it fully functional and visually polished.'
    : 'You are an expert Python developer. Generate a complete Python desktop app using tkinter only (no pip installs). Output ONLY valid Python code, no explanation, no markdown fences. Fully functional and well-structured.';

  const fullPrompt = `${sysPrompt}\n\nBuild this ${appType === 'web' ? 'web' : 'Python desktop'} app: ${prompt}\nStyle: ${styleDesc}\nComplexity: ${complexDesc}\n\nReturn ONLY the file content.`;

  try {
    const geminiRes = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${process.env.GEMINI_API_KEY}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: fullPrompt }] }],
          generationConfig: { maxOutputTokens: 8192, temperature: 0.7 }
        })
      }
    );
    const data = await geminiRes.json();
    if (data.error) return res.status(500).json({ error: data.error.message });

    let code = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
    code = code.replace(/^```[a-z]*\n?/i, '').replace(/\n?```$/, '').trim();
    res.json({ code });
  } catch (e) {
    res.status(500).json({ error: 'Generation failed: ' + e.message });
  }
});

app.listen(PORT, () => console.log(`Server running on http://localhost:${PORT}`));
