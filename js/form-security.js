/*
 * Shared helper for the forms that send to /.netlify/functions/form-submit
 * (quiz, quick quiz, 5 Signs, homepage newsletter).
 *
 * - Records formStartedAt when the form is first on screen.
 * - Loads Cloudflare Turnstile only once someone starts using the form, renders it
 *   into the form's .turnstile-slot (site key and action are in the HTML), and waits
 *   for a token on submit. Turnstile is invisible unless Cloudflare needs a click.
 * - Sends the honeypot (`website`), timestamps and token with the form's own fields.
 *
 * Webhook URLs must never appear in client-side code: the function forwards server-side.
 * /js/* is cached for a year (_headers): bump ?v= on every page that loads this after editing.
 *
 * Usage: HSCForm.submit(formElement, 'newsletter', payload).then(ok).catch(function (err) { err.status ... });
 */
(function () {
    'use strict';

    var ENDPOINT = '/.netlify/functions/form-submit';
    var TURNSTILE_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    var MIN_FORM_MS = 3200;       // the server requires more than 3s on the form
    var TOKEN_WAIT_MS = 20000;
    var turnstileLoading = null;

    function loadTurnstile() {
        if (window.turnstile) return Promise.resolve(window.turnstile);
        if (turnstileLoading) return turnstileLoading;
        turnstileLoading = new Promise(function (resolve, reject) {
            var s = document.createElement('script');
            s.src = TURNSTILE_SRC;
            s.async = true;
            s.onload = function () { resolve(window.turnstile); };
            s.onerror = function () { turnstileLoading = null; reject(new Error('turnstile_load')); };
            document.head.appendChild(s);
        });
        return turnstileLoading;
    }

    function findSlot(form) {
        var sel = form.getAttribute('data-turnstile-slot');
        return (sel && document.querySelector(sel)) || form.querySelector('.turnstile-slot');
    }

    function protect(form) {
        if (form.__hscForm) return form.__hscForm;

        var state = { startedAt: null, token: '', widgetId: null, rendering: null, waiters: [] };
        form.__hscForm = state;

        function markShown() { if (!state.startedAt) state.startedAt = Date.now(); }

        if ('IntersectionObserver' in window) {
            var io = new IntersectionObserver(function (entries) {
                if (entries.some(function (e) { return e.isIntersecting; })) { markShown(); io.disconnect(); }
            });
            io.observe(form);
        } else {
            markShown();
        }

        function settle(token) {
            state.token = token || '';
            var waiting = state.waiters;
            state.waiters = [];
            waiting.forEach(function (w) { if (token) w.resolve(token); else w.reject(new Error('turnstile_error')); });
        }

        state.render = function () {
            if (state.rendering) return state.rendering;
            var slot = findSlot(form);
            if (!slot) return Promise.reject(new Error('turnstile_slot'));
            state.rendering = loadTurnstile().then(function (ts) {
                state.widgetId = ts.render(slot, {
                    sitekey: slot.getAttribute('data-sitekey'),
                    action: slot.getAttribute('data-action'),
                    appearance: 'interaction-only',
                    size: 'flexible',
                    callback: function (token) { settle(token); },
                    'expired-callback': function () { state.token = ''; ts.reset(state.widgetId); },
                    'error-callback': function () { settle(''); return true; }
                });
            }, function (err) { state.rendering = null; throw err; });
            return state.rendering;
        };

        // Start Turnstile as soon as someone engages with the form, so a token is
        // usually ready by the time they press the button.
        ['focusin', 'pointerdown'].forEach(function (type) {
            form.addEventListener(type, function () { state.render().catch(function () {}); }, { once: true });
        });

        state.getToken = function () {
            if (state.token) return Promise.resolve(state.token);
            return state.render().then(function () {
                if (state.token) return state.token;
                return new Promise(function (resolve, reject) {
                    var waiter = { resolve: resolve, reject: reject };
                    state.waiters.push(waiter);
                    setTimeout(function () {
                        var i = state.waiters.indexOf(waiter);
                        if (i > -1) { state.waiters.splice(i, 1); reject(new Error('turnstile_timeout')); }
                    }, TOKEN_WAIT_MS);
                });
            });
        };

        // Tokens are single use: get a fresh one after every attempt.
        state.resetToken = function () {
            state.token = '';
            if (window.turnstile && state.widgetId !== null) window.turnstile.reset(state.widgetId);
        };

        return state;
    }

    function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

    function submit(form, formName, payload) {
        var state = protect(form);
        if (!state.startedAt) state.startedAt = Date.now();

        return state.getToken().then(function (token) {
            var elapsed = Date.now() - state.startedAt;
            return (elapsed < MIN_FORM_MS ? wait(MIN_FORM_MS - elapsed) : Promise.resolve()).then(function () { return token; });
        }).then(function (token) {
            var honeypot = form.querySelector('input[name="website"]');
            var body = Object.assign({}, payload, {
                form: formName,
                website: honeypot ? honeypot.value : '',
                formStartedAt: state.startedAt,
                formSubmittedAt: Date.now(),
                turnstileToken: token
            });
            return fetch(ENDPOINT, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                credentials: 'same-origin',
                body: JSON.stringify(body)
            });
        }).then(function (res) {
            return res.json().catch(function () { return {}; }).then(function (data) {
                state.resetToken();
                if (res.ok && data && data.ok) return data;
                var err = new Error((data && data.error) || 'failed');
                err.status = res.status;
                throw err;
            });
        }, function (err) {
            state.resetToken();
            throw err;
        });
    }

    window.HSCForm = { protect: protect, submit: submit };

    function autoProtect() {
        var forms = document.querySelectorAll('form[data-hsc-form]');
        for (var i = 0; i < forms.length; i++) protect(forms[i]);
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', autoProtect);
    else autoProtect();
})();
