(function () {
  'use strict';
  var bar = document.querySelector('.bar');
  if (!bar) return;
  var stuck = false;
  var ticking = false;
  var lastH = 0;
  var update = function () {
    ticking = false;
    var next = window.scrollY > 6;
    if (next !== stuck) {
      stuck = next;
      bar.classList.toggle('is-stuck', stuck);
    }
  };
  window.addEventListener(
    'scroll',
    function () {
      if (!ticking) {
        ticking = true;
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(update);
        else update();
      }
    },
    { passive: true },
  );
  if (window.scrollY > 6) update();
  var syncBarHeight = function () {
    var h = Math.ceil(bar.getBoundingClientRect().height);
    if (h > 0 && h !== lastH) {
      lastH = h;
      document.documentElement.style.setProperty('--bar-h', h + 'px');
    }
  };
  window.addEventListener('resize', syncBarHeight, { passive: true });
  window.addEventListener('hashchange', syncBarHeight, { passive: true });
  document.addEventListener(
    'click',
    function (e) {
      if (e.target && e.target.closest && e.target.closest('a[href^="#"]')) syncBarHeight();
    },
    { passive: true },
  );
  if (location.hash) syncBarHeight();
  else if (typeof requestAnimationFrame === 'function') requestAnimationFrame(syncBarHeight);
  else syncBarHeight();
})();
