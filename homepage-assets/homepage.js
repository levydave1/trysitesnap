const gallery = document.querySelector('.comparison-grid');
const zoomDialog = document.getElementById('example-zoom');
const zoomTitle = document.getElementById('example-zoom-title');
const zoomImage = zoomDialog.querySelector('.example-dialog-image');
const zoomHelp = zoomDialog.querySelector('.example-dialog-help');
const zoomExplanation = zoomHelp.querySelector('.example-dialog-explanation');
const zoomButtons = [...zoomDialog.querySelectorAll('[data-side]')];
const mobileLayout = window.matchMedia('(max-width: 680px)');
const imageCache = new Map();
const examples = [...gallery.querySelectorAll('.comparison-card')].map(card => ({
    name: card.dataset.example,
    business: card.dataset.business,
    title: card.querySelector('h3').textContent,
    explanation: card.querySelector('.comparison-info p'),
    picture: card.querySelector('picture'),
    buttons: [...card.querySelectorAll('[data-side]')],
    zoom: card.querySelector('.comparison-zoom'),
    side: 'After'
}));
let activeExample;
let galleryIsNear = false;

function imageUrl(example, side, size, thumbnail) {
    return `/homepage-assets/${example.name}-${side.toLowerCase()}-${size}${thumbnail ? '-thumb' : ''}.webp`;
}

function setPicture(picture, example, thumbnail) {
    const image = picture.querySelector('img');
    picture.querySelector('source').srcset = imageUrl(example, example.side, 'mobile', thumbnail);
    image.src = imageUrl(example, example.side, 'desktop', thumbnail);
    image.alt = `${example.business} — ${example.side === 'Before' ? 'original website' : 'SiteSnap redesign'}`;
}

function preloadImage(url, priority = 'low') {
    let cached = imageCache.get(url);
    if (!cached) {
        const image = new Image();
        image.fetchPriority = priority;
        image.src = url;
        const ready = image.decode().then(() => true, () => {
            imageCache.delete(url);
            return false;
        });
        cached = { image, ready };
        imageCache.set(url, cached);
    }
    if (priority === 'high') cached.image.fetchPriority = priority;
    return cached.ready;
}

async function preloadGallery() {
    const size = mobileLayout.matches ? 'mobile' : 'desktop';
    const images = examples.flatMap(example => ['Before', 'After'].map(side => ({ example, side })));
    await Promise.all(images.map(({ example, side }) => preloadImage(imageUrl(example, side, size, true))));
    await Promise.all(images.map(({ example, side }) => preloadImage(imageUrl(example, side, size, false))));
}

function updateButtons(buttons, side) {
    buttons.forEach(button => button.setAttribute('aria-pressed', String(button.dataset.side === side)));
}

function renderZoom(example) {
    const side = example.side;
    const size = mobileLayout.matches ? 'mobile' : 'desktop';
    const display = example.picture.cloneNode(true);
    zoomTitle.textContent = `${example.title} · ${side}`;
    updateButtons(zoomButtons, side);
    zoomImage.replaceChildren(display);
    preloadImage(imageUrl(example, side, size, false), 'high').then(loaded => {
        if (loaded && zoomDialog.open && zoomImage.firstElementChild === display) setPicture(display, example, false);
    });
}

function selectSide(example, side) {
    if (example.side === side) return;
    example.side = side;
    setPicture(example.picture, example, true);
    updateButtons(example.buttons, side);
    if (activeExample === example && zoomDialog.open) renderZoom(example);
}

for (const example of examples) {
    for (const button of example.buttons) {
        button.addEventListener('click', () => selectSide(example, button.dataset.side));
    }
    example.zoom.addEventListener('click', () => {
        activeExample = example;
        zoomHelp.open = false;
        zoomExplanation.replaceChildren(example.explanation.cloneNode(true));
        renderZoom(example);
        zoomDialog.showModal();
    });
}

for (const button of zoomButtons) {
    button.addEventListener('click', () => selectSide(activeExample, button.dataset.side));
}

zoomDialog.addEventListener('click', event => {
    if (event.target === zoomDialog) zoomDialog.close();
});

zoomDialog.addEventListener('close', () => {
    if (!zoomDialog.open) {
        activeExample = undefined;
        zoomImage.replaceChildren();
    }
});

const observer = new IntersectionObserver(entries => {
    if (!entries.some(entry => entry.isIntersecting)) return;
    observer.disconnect();
    galleryIsNear = true;
    preloadGallery();
}, { rootMargin: '500px 0px' });
observer.observe(gallery);

mobileLayout.addEventListener('change', () => {
    if (galleryIsNear) preloadGallery();
    if (zoomDialog.open) renderZoom(activeExample);
});

const walkthrough = document.querySelector('.walkthrough');
const walkthroughButton = walkthrough.querySelector('.walkthrough-trigger');
const walkthroughVideo = walkthrough.querySelector('video');
const walkthroughStatus = walkthrough.querySelector('.walkthrough-status');

walkthroughButton.addEventListener('click', () => {
    walkthroughStatus.hidden = true;
    walkthroughButton.hidden = true;
    walkthroughVideo.hidden = false;
    walkthroughVideo.poster = walkthroughButton.querySelector('img').currentSrc;
    walkthroughVideo.src = walkthrough.dataset.videoSrc;
    walkthroughVideo.focus({ preventScroll: true });
    walkthroughVideo.play().catch(() => {
        // The native play control remains available if playback was interrupted.
    });
});

walkthroughVideo.addEventListener('error', () => {
    walkthroughVideo.hidden = true;
    walkthroughButton.hidden = false;
    walkthroughStatus.hidden = false;
    walkthroughButton.focus({ preventScroll: true });
});
