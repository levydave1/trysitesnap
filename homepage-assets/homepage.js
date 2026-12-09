const zoomDialog = document.getElementById('example-zoom');
const zoomTitle = document.getElementById('example-zoom-title');
const zoomImage = zoomDialog.querySelector('.example-dialog-image');

zoomDialog.addEventListener('click', event => {
    if (event.target === zoomDialog) zoomDialog.close();
});

document.querySelectorAll('.comparison-card').forEach(card => {
    const buttons = [...card.querySelectorAll('[data-side]')];
    const title = card.querySelector('h3').textContent;
    const picture = card.querySelector('picture');
    const image = picture.querySelector('img');
    const mobile = picture.querySelector('source');

    card.querySelector('.comparison-zoom').addEventListener('click', () => {
        const side = buttons.find(button => button.getAttribute('aria-pressed') === 'true').dataset.side;
        zoomTitle.textContent = `${title} · ${side}`;
        zoomImage.replaceChildren(picture.cloneNode(true));
        zoomDialog.showModal();
    });

    buttons.forEach(button => {
        button.addEventListener('click', () => {
            if (button.getAttribute('aria-pressed') === 'true') return;
            const side = button.dataset.side.toLowerCase();
            const path = `/homepage-assets/${card.dataset.example}-${side}`;
            mobile.srcset = `${path}-mobile.webp`;
            image.src = `${path}-desktop.webp`;
            image.alt = `${card.dataset.business} — ${side === 'before' ? 'original website' : 'SiteSnap redesign'}`;
            buttons.forEach(option => {
                option.setAttribute('aria-pressed', String(option === button));
            });
        });
    });
});
