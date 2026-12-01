/*
 * Homepage student showcase (#instagram).
 *
 * 1) Showcase videos: each .insta-card with a data-video path plays that MP4 inline
 *    when tapped, but only if the file exists on the server. Until the file is
 *    uploaded (or if it is missing) the card stays a link to our Instagram profile.
 *    Videos live in /video/ (compressed: 540x960 H.264, faststart).
 *
 * 2) Optional Behold feed: if data-feed-url on .insta-track is set to a Behold JSON
 *    feed (https://feeds.behold.so/XXXX), the cards are replaced with our latest
 *    Instagram posts. Leave it empty to keep the showcase videos.
 *
 * /js/* is cached for a year (_headers): bump ?v= in index.html after editing.
 */
(function () {
    'use strict';

    var track = document.querySelector('.insta-track');
    if (!track) return;

    // ---------- 1) Showcase videos ----------
    function stopOthers(current) {
        track.querySelectorAll('video').forEach(function (v) { if (v !== current) v.pause(); });
    }

    function makePlayable(card) {
        var src = card.getAttribute('data-video');
        var img = card.querySelector('img');
        var caption = card.querySelector('.insta-caption');

        card.classList.add('is-playable');
        card.setAttribute('aria-label', 'Play video: ' + (caption ? caption.textContent : 'student showcase'));

        var play = document.createElement('span');
        play.className = 'insta-play';
        play.setAttribute('aria-hidden', 'true');
        play.innerHTML = '<i class="fa-solid fa-play"></i>';
        card.appendChild(play);

        card.addEventListener('click', function (e) {
            e.preventDefault();
            if (card.classList.contains('is-playing')) return;

            var video = document.createElement('video');
            video.src = src;
            video.poster = img ? (img.currentSrc || img.src) : '';
            video.controls = true;
            video.playsInline = true;
            video.setAttribute('playsinline', '');
            video.preload = 'auto';
            video.addEventListener('play', function () { stopOthers(video); });

            var picture = card.querySelector('picture') || img;
            if (picture) picture.replaceWith(video);
            card.classList.add('is-playing');
            card.removeAttribute('href');
            var p = video.play();
            if (p && p.catch) p.catch(function () { /* user can press play */ });
        });
    }

    // Opened straight from disk (file://): Chrome blocks fetch(), so ask a
    // <video> element whether it can read the file's metadata instead.
    function probeWithVideo(card, src) {
        var probe = document.createElement('video');
        probe.preload = 'metadata';
        probe.muted = true;
        probe.addEventListener('loadedmetadata', function () { makePlayable(card); probe.removeAttribute('src'); probe.load(); }, { once: true });
        probe.src = src;
    }

    track.querySelectorAll('.insta-card[data-video]').forEach(function (card) {
        var src = card.getAttribute('data-video');
        if (!/^video\/[a-z0-9-]+\.mp4$/.test(src)) return;
        if (location.protocol === 'file:') { probeWithVideo(card, src); return; }
        fetch(src, { method: 'HEAD' })
            .then(function (res) {
                var type = res.headers.get('content-type') || '';
                if (res.ok && type.indexOf('video') === 0) makePlayable(card);
            })
            .catch(function () { /* keep the Instagram link */ });
    });

    // ---------- 2) Optional Behold feed ----------
    var feedUrl = (track.getAttribute('data-feed-url') || '').trim();
    var count = parseInt(track.getAttribute('data-count'), 10) || 3;
    if (!/^https:\/\/feeds\.behold\.so\/[A-Za-z0-9_-]+$/.test(feedUrl)) return;

    function pickImage(post) {
        var s = post.sizes || {};
        var size = s.large || s.medium || s.full || s.small;
        if (size && size.mediaUrl) return size.mediaUrl;
        if (post.thumbnailUrl) return post.thumbnailUrl;
        if (post.mediaType !== 'VIDEO' && post.mediaUrl) return post.mediaUrl;
        return null;
    }

    function shortCaption(post) {
        var text = (post.prunedCaption || post.caption || '').replace(/\s+/g, ' ').trim();
        return text.length > 90 ? text.slice(0, 87).replace(/\s+\S*$/, '') + '…' : text;
    }

    function buildCard(post) {
        var img = pickImage(post);
        if (!img || !/^https:\/\/www\.instagram\.com\//.test(post.permalink || '')) return null;
        var isVideo = post.mediaType === 'VIDEO' || post.isReel;

        var a = document.createElement('a');
        a.className = 'insta-card';
        a.href = post.permalink;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';

        var picture = document.createElement('img');
        picture.src = img;
        picture.alt = shortCaption(post) || 'Instagram post from Head Start Coding';
        picture.loading = 'lazy';
        picture.width = 540;
        picture.height = 960;
        a.appendChild(picture);

        var tag = document.createElement('span');
        tag.className = 'insta-tag';
        tag.innerHTML = isVideo
            ? '<i class="fa-solid fa-play" aria-hidden="true"></i> Reel'
            : '<i class="fa-brands fa-instagram" aria-hidden="true"></i> Post';
        a.appendChild(tag);

        var caption = shortCaption(post);
        if (caption) {
            var cap = document.createElement('span');
            cap.className = 'insta-caption';
            cap.textContent = caption;
            a.appendChild(cap);
        }
        return a;
    }

    fetch(feedUrl, { credentials: 'omit' })
        .then(function (res) { if (!res.ok) throw new Error(res.status); return res.json(); })
        .then(function (data) {
            var posts = Array.isArray(data) ? data : (data && data.posts) || [];
            var cards = [];
            for (var i = 0; i < posts.length && cards.length < count; i++) {
                var card = buildCard(posts[i]);
                if (card) cards.push(card);
            }
            if (!cards.length) return;
            track.innerHTML = '';
            cards.forEach(function (c) { track.appendChild(c); });
            track.classList.add('is-live');
        })
        .catch(function () { /* keep the existing cards */ });
})();
