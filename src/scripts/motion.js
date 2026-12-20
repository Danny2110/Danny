// motion.js — gentle reveal-on-scroll. No dependencies.
// Adds .js-motion to <html> and .reveal / .is-visible to page blocks.
// Content stays visible without JS and when reduced motion is requested.
(function () {
  var reduce = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (reduce || !("IntersectionObserver" in window)) return;
  document.documentElement.classList.add("js-motion");

  var groups = [
    [".hub-hero", 0],
    [".hub-featured__inner", 0],
    [".app-card", 1],
    [".tile", 0],
    [".feature", 1],
    [".shot", 1],
    [".dl-wrap", 0],
    [".notfound", 0]
  ];

  var targets = [];
  groups.forEach(function (group) {
    var els = document.querySelectorAll(group[0]);
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      el.classList.add("reveal");
      if (group[1] && i) {
        el.style.setProperty("--reveal-delay", Math.min(i, 6) * 70 + "ms");
      }
      targets.push(el);
    }
  });
  if (!targets.length) return;

  var io = new IntersectionObserver(function (entries) {
    for (var i = 0; i < entries.length; i++) {
      var entry = entries[i];
      if (!entry.isIntersecting) continue;
      entry.target.classList.add("is-visible");
      io.unobserve(entry.target);
    }
  }, { rootMargin: "0px 0px -8% 0px", threshold: 0.08 });

  for (var j = 0; j < targets.length; j++) io.observe(targets[j]);
})();
