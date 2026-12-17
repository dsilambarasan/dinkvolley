// Contact us page.
(async () => {
  const $ = (id) => document.getElementById(id);
  const form = $("contactForm");

  // Signed-in visitors do not have to retype their name and email.
  try {
    const response = await fetch("/api/me");
    if (response.ok) {
      const me = await response.json();
      form.elements.name.value = me.name;
      form.elements.email.value = me.email;
    }
  } catch { /* not signed in */ }

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = form.querySelector('button[type="submit"]');
    button.disabled = true;
    $("error").hidden = true;
    try {
      const response = await fetch("/api/contact", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(Object.fromEntries(new FormData(form)))
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || "Your message could not be sent.");
      form.hidden = true;
      $("intro").hidden = true;
      $("done").textContent = "Thank you. Your message has been sent and we will reply to your email soon.";
      $("done").hidden = false;
    } catch (error) {
      $("error").textContent = error.message;
      $("error").hidden = false;
      button.disabled = false;
    }
  });
})();
