// Runs in <head> so a saved account palette is present before the first paint.
(() => {
    'use strict';
    const ids = Object.freeze([
        'default', 'black-gold', 'graphite-ice', 'slate-sky',
        'obsidian-silver', 'carbon-amber', 'basalt-sage',
        'merlot', 'espresso', 'forest-ivory'
    ]);
    const root = document.documentElement;
    let savedUser = null;
    let savedPalette = 'default';
    let draft = null;

    function valid(value) { return ids.includes(value); }
    function normalize(value) { return valid(value) ? value : 'default'; }
    function apply(value) {
        const palette = normalize(value);
        root.dataset.palette = palette;
        root.classList.toggle('palette-custom', palette !== 'default');
    }
    function syncProfile(profile) {
        const user = profile?.id || null;
        if (user !== savedUser || !profile) draft = null;
        savedUser = user;
        savedPalette = normalize(profile?.metadata?.palette);
        apply(draft === null ? savedPalette : draft);
    }
    function reset(profile) {
        draft = null;
        syncProfile(profile);
    }
    function readCache() {
        try { return JSON.parse(localStorage.getItem('cached_profile')); }
        catch (_) { return null; }
    }

    window.EVPalette = Object.freeze({
        valid, normalize, syncProfile, reset,
        preview(value) {
            const palette = normalize(value);
            draft = palette === savedPalette ? null : palette;
            apply(palette);
        }
    });
    syncProfile(readCache());
    window.addEventListener('storage', event => {
        if (event.key === 'cached_profile' || event.key === null) syncProfile(readCache());
    });
})();
