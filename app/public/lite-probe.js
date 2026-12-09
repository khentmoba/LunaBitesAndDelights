(function () {
  var c = navigator.connection || {};
  var lite =
    c.saveData === true ||
    /^(slow-)?2g$|^3g$/.test(c.effectiveType || '') ||
    (navigator.deviceMemory && navigator.deviceMemory <= 2) ||
    (navigator.hardwareConcurrency && navigator.hardwareConcurrency <= 2) ||
    (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  if (lite) document.documentElement.setAttribute('data-lite', '');
})();
