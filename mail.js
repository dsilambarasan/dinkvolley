const nodemailer = require("nodemailer");

// Sends email through an SMTP mailbox (for example support@dinkvolley.com on Hostinger).
// Without SMTP_HOST nothing is sent; the message is only reported on the server console.
function createMailer(env, appUrl) {
  const host = env.SMTP_HOST;
  const port = Number(env.SMTP_PORT) || 465;
  const from = env.MAIL_FROM || "DinkVolley <support@dinkvolley.com>";
  const transport = host
    ? nodemailer.createTransport({
        host,
        port,
        secure: port === 465,
        auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASS } : undefined,
        connectionTimeout: 15000,
        greetingTimeout: 15000,
        socketTimeout: 20000
      })
    : null;

  return {
    enabled: Boolean(transport),
    async send({ to, subject, text, html, replyTo }) {
      if (!transport) {
        console.warn(`Email not sent to ${to}: SMTP_HOST is not set.`);
        // On a local test copy the message is shown here, so the link can still be used.
        if (appUrl.startsWith("http://")) console.log(`\n--- Email to ${to}: ${subject}\n${text}\n---\n`);
        return;
      }
      await transport.sendMail({ from, to, subject, text, html, replyTo: replyTo || from });
    }
  };
}

const escapeHtml = (value) => String(value).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

function resetEmail({ name, link, appUrl }) {
  const text = `Hi ${name},

Someone asked to reset the password for your DinkVolley account. Use this link to choose a new one. It works once and expires in 1 hour:

${link}

If you did not ask for this, you can ignore this email. Your password has not changed.

DinkVolley
${appUrl}`;
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;max-width:480px;margin:auto;color:#17241d">
  <h2 style="margin:0 0 12px">Reset your password</h2>
  <p>Hi ${escapeHtml(name)},</p>
  <p>Someone asked to reset the password for your DinkVolley account. The link works once and expires in 1 hour.</p>
  <p><a href="${escapeHtml(link)}" style="display:inline-block;padding:12px 20px;background:#245c3d;color:#fff;border-radius:8px;text-decoration:none;font-weight:bold">Choose a new password</a></p>
  <p style="font-size:13px;color:#566058">Or paste this into your browser:<br>${escapeHtml(link)}</p>
  <p style="font-size:13px;color:#566058">If you did not ask for this, ignore this email. Your password has not changed.</p>
</div>`;
  return { subject: "Reset your DinkVolley password", text, html };
}

module.exports = { createMailer, resetEmail };
