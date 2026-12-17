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

const shell = (inner) => `<div style="font-family:Arial,Helvetica,sans-serif;max-width:480px;margin:auto;color:#17241d">${inner}</div>`;
const button = (link, label) => `<p><a href="${escapeHtml(link)}" style="display:inline-block;padding:12px 20px;background:#245c3d;color:#fff;border-radius:8px;text-decoration:none;font-weight:bold">${escapeHtml(label)}</a></p>`;

// Sent once after an account is made, by the person, with Google, or by an admin.
function welcomeEmail({ name, appUrl, byAdmin }) {
  const intro = byAdmin
    ? "A DinkVolley admin created an account for you. They will give you your temporary password. After you log in, you can change it under My profile."
    : "Your DinkVolley account is ready. You can now join clubs, follow tournaments and play King of the Court.";
  const text = `Hi ${name},

Welcome to DinkVolley!

${intro}

Open DinkVolley: ${appUrl}/login

If you did not create this account, reply to this email or contact us at ${appUrl}/contact.

DinkVolley`;
  const html = shell(`<h2 style="margin:0 0 12px">Welcome to DinkVolley</h2>
  <p>Hi ${escapeHtml(name)},</p><p>${escapeHtml(intro)}</p>${button(`${appUrl}/login`, "Open DinkVolley")}
  <p style="font-size:13px;color:#566058">If you did not create this account, reply to this email or <a href="${escapeHtml(appUrl)}/contact">contact us</a>.</p>`);
  return { subject: byAdmin ? "Your DinkVolley account is ready" : "Welcome to DinkVolley", text, html };
}

// A heads-up whenever a password changes, in case it was not the owner.
function passwordChangedEmail({ name, appUrl, when = new Date(), by = "you" }) {
  const time = when.toISOString().replace("T", " ").slice(0, 16) + " UTC";
  const who = by === "admin" ? "A DinkVolley admin changed" : "You changed";
  const text = `Hi ${name},

${who} the password for your DinkVolley account on ${time}. You were signed out on your other devices.

If this was expected, there is nothing more to do.

If it was not, reset your password right away at ${appUrl}/forgot and contact us at ${appUrl}/contact.

DinkVolley`;
  const html = shell(`<h2 style="margin:0 0 12px">Your password was changed</h2>
  <p>Hi ${escapeHtml(name)},</p>
  <p>${who} the password for your DinkVolley account on ${escapeHtml(time)}. You were signed out on your other devices.</p>
  <p>If this was expected, there is nothing more to do.</p>
  <p><strong>If it was not,</strong> reset your password right away.</p>${button(`${appUrl}/forgot`, "Reset my password")}
  <p style="font-size:13px;color:#566058">You can also <a href="${escapeHtml(appUrl)}/contact">contact us</a>.</p>`);
  return { subject: "Your DinkVolley password was changed", text, html };
}

// Sends without making the person wait, and never lets a mail problem break what they were doing.
function notify(mailer, to, message) {
  mailer.send({ to, ...message }).catch((error) => console.error(`Email to ${to} failed:`, error.message));
}

module.exports = { createMailer, resetEmail, welcomeEmail, passwordChangedEmail, notify };
