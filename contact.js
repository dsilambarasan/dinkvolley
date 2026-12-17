const express = require("express");

const text = (value, max) => (typeof value === "string" ? value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").trim().slice(0, max) : "");
const oneLine = (value, max) => text(value, max).replace(/\s+/g, " ");

// The Contact us form: emails the message to the support mailbox. Nothing is stored.
function createContactRouter({ mailer, to, appUrl }) {
  const router = express.Router();
  const attempts = new Map(); // address -> { count, resetAt }

  router.post("/", async (request, response) => {
    const now = Date.now();
    for (const [key, entry] of attempts) if (entry.resetAt < now) attempts.delete(key);
    const entry = attempts.get(request.ip) ?? { count: 0, resetAt: now + 60 * 60000 };
    if (entry.count >= 5) {
      response.status(429).json({ error: "You have sent several messages already. Please try again later." });
      return;
    }
    // A field real visitors never see. Bots fill it in, so their message is dropped without a hint.
    if (request.body?.website) {
      response.json({ ok: true });
      return;
    }
    const name = oneLine(request.body?.name, 80);
    const email = oneLine(request.body?.email, 254).toLowerCase();
    const phone = oneLine(request.body?.phone, 30);
    const message = text(request.body?.message, 2000);
    if (!name) return response.status(400).json({ error: "Enter your name." });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return response.status(400).json({ error: "Enter a valid email address." });
    if (phone && !/^[0-9+()\-.\s]{5,30}$/.test(phone)) return response.status(400).json({ error: "Enter a valid phone number, or leave it empty." });
    if (message.length < 10) return response.status(400).json({ error: "Write a message of at least 10 characters." });
    // On the live site a message must really go out; a local test copy only prints it.
    if (!mailer.enabled && appUrl.startsWith("https:")) {
      response.status(503).json({ error: "The contact form is not available right now. Please try again later." });
      return;
    }
    // Only messages that are really sent count, so a typo does not use up someone's five an hour.
    attempts.set(request.ip, entry);
    entry.count += 1;
    try {
      await mailer.send({
        to,
        replyTo: `"${name.replace(/["\\]/g, "")}" <${email}>`,
        subject: `Contact form: ${name}`.slice(0, 120),
        text: `Name: ${name}\nEmail: ${email}\nPhone: ${phone || "not given"}\nSent: ${new Date().toISOString()}\n\n${message}`
      });
    } catch (error) {
      console.error("Contact email failed:", error.message);
      response.status(502).json({ error: "Your message could not be sent. Please try again in a few minutes." });
      return;
    }
    response.json({ ok: true });
  });

  return router;
}

module.exports = { createContactRouter };
