// Asks before submitting any form carrying data-confirm.
document.addEventListener("submit", (event) => {
  const message = event.target instanceof HTMLFormElement ? event.target.dataset.confirm : undefined;
  if (message && !confirm(message)) event.preventDefault();
});

// Disables the submit buttons of a form carrying data-submit-once once it is
// submitted, so a double click can't send it twice (e.g. a test SMS).
document.addEventListener("submit", (event) => {
  const form = event.target;
  if (!(form instanceof HTMLFormElement) || !("submitOnce" in form.dataset) || event.defaultPrevented) return;
  // After this tick, so the clicked button's own value is still submitted.
  setTimeout(() => {
    for (const button of form.querySelectorAll("button[type=submit]")) button.disabled = true;
  });
});
