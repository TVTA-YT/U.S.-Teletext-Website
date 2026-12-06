// ~ Bootstrap image dialog.

import { Dialog } from "https://cdn.jsdelivr.net/npm/bootstrap@6.0.0-alpha.2/dist/js/bootstrap.bundle.min.js";

const dialogElement = document.getElementById("imageModal");
const dialog = Dialog.getOrCreateInstance(dialogElement);
const modalImage = document.getElementById("modalImage");
const modalCaption = document.getElementById("modalCaption");
const modalTitle = document.getElementById("imageModalLabel");

const IMAGE_SELECTOR = ".figure-img, .teletext-preview";

function openImage(item) {
    const image = item.matches("img") ? item : item.querySelector("img");
    if (!image) return;

    const caption = image.dataset.bsCaption || "Default caption.";

    modalImage.src = image.getAttribute("src");
    modalImage.alt = image.getAttribute("alt") || caption;
    modalCaption.textContent = caption;
    modalTitle.textContent = caption;

    dialog.show(item);
}

document.addEventListener("click", (event) => {
    const item = event.target.closest(IMAGE_SELECTOR);
    if (item) openImage(item);
});