/* Harborline Spatial — Synthetic Seed Fixture Script
 * Deliberately triggers high-frequency badge flicker without reduced-motion checks
 * so Review Studio motion capture can detect and propose a calmer fix.
 */
(function () {
  const badges = document.querySelectorAll(".flicker-badge");
  if (badges.length > 0) {
    let dim = false;
    window.setInterval(function () {
      dim = !dim;
      badges.forEach(function (el) {
        el.classList.toggle("is-dim", dim);
      });
    }, 360);
  }

  const form = document.querySelector("[data-demo-contact-form]");
  if (form) {
    form.addEventListener("submit", function (event) {
      event.preventDefault();
      const status = document.querySelector("[data-form-status]");
      if (status) {
        status.textContent = "Inquiry recorded locally (synthetic fixture form).";
      }
    });
  }
})();
