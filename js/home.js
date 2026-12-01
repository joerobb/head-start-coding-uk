/*
 * Homepage: sticky "Book a free taster" bar on phones and tablets.
 * It appears once the hero button has scrolled off screen, and hides again while
 * the free taster section (it has its own button), contact form, newsletter or
 * footer is on screen, so it never doubles up or covers a form.
 * The bar is hidden by CSS from 992px up, where the nav has its own button.
 *
 * /js/* is cached for a year (_headers): bump ?v= in index.html after editing.
 */
(function () {
    'use strict';

    var bar = document.querySelector('.sticky-cta');
    var heroCta = document.querySelector('.hero-cta');
    if (!bar || !heroCta || !('IntersectionObserver' in window)) return;

    var link = bar.querySelector('a');
    var heroGone = false;
    var blockers = new Set();

    function update() {
        var show = heroGone && blockers.size === 0;
        bar.classList.toggle('is-visible', show);
        document.body.classList.toggle('has-sticky-cta', show);
        bar.setAttribute('aria-hidden', show ? 'false' : 'true');
        if (link) link.tabIndex = show ? 0 : -1;
    }

    // Hero button: "gone" only once it has scrolled up past the top of the screen
    new IntersectionObserver(function (entries) {
        entries.forEach(function (e) {
            heroGone = !e.isIntersecting && e.boundingClientRect.top < 0;
        });
        update();
    }).observe(heroCta);

    // Sections the bar should never cover
    var hideOver = document.querySelectorAll('.taster-section, #contact-form, #newsletter, .footer');
    var io = new IntersectionObserver(function (entries) {
        entries.forEach(function (e) {
            if (e.isIntersecting) blockers.add(e.target); else blockers.delete(e.target);
        });
        update();
    });
    hideOver.forEach(function (el) { io.observe(el); });
})();
