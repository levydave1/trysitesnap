const zoomDialog = document.getElementById('example-zoom');
const zoomTitle = document.getElementById('example-zoom-title');
const zoomImage = zoomDialog.querySelector('.example-dialog-image');

zoomDialog.addEventListener('click', event => {
    if (event.target === zoomDialog) zoomDialog.close();
});

zoomDialog.addEventListener('close', () => {
    if (!zoomDialog.open) zoomImage.replaceChildren();
});

document.querySelectorAll('.comparison-card').forEach(card => {
    const buttons = [...card.querySelectorAll('[data-side]')];
    const title = card.querySelector('h3').textContent;
    const picture = card.querySelector('picture');
    function setPicture(target, side, variant) {
        const state = side.toLowerCase();
        const path = `/homepage-assets/${card.dataset.example}-${state}`;
        const image = target.querySelector('img');
        target.querySelector('source').srcset = `${path}-mobile${variant}.webp`;
        image.src = `${path}-desktop${variant}.webp`;
        image.alt = `${card.dataset.business} — ${state === 'before' ? 'original website' : 'SiteSnap redesign'}`;
    }

    card.querySelector('.comparison-zoom').addEventListener('click', () => {
        const side = buttons.find(button => button.getAttribute('aria-pressed') === 'true').dataset.side;
        zoomTitle.textContent = `${title} · ${side}`;
        const fullPicture = picture.cloneNode(true);
        setPicture(fullPicture, side, '');
        zoomImage.replaceChildren(fullPicture);
        zoomDialog.showModal();
    });

    buttons.forEach(button => {
        button.addEventListener('click', () => {
            if (button.getAttribute('aria-pressed') === 'true') return;
            setPicture(picture, button.dataset.side, '-thumb');
            buttons.forEach(option => {
                option.setAttribute('aria-pressed', String(option === button));
            });
        });
    });
});
