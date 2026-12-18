// Client side for html/submissions.html (replaces the /api/submit -> Formspree POST).
// Needs JSZip on the page (e.g. https://cdn.jsdelivr.net/npm/jszip@3/dist/jszip.min.js).
//
// The page decodes the .t33/.t34 and builds the ZIP first, then calls:
//
//   const result = await submitSample({
//     dataset: "nbcTeletext",                  // key from index.js `tables` (teletext datasets only)
//     fields: {                                // keys are column names
//       Date: "1984-03-05",                    // required, YYYY-MM-DD (Year and Month are filled in from it)
//       Network: "NBC",                        // required
//       Affiliate: "WLWT",                     // required when Network is CBS or NBC
//       Service_Name: "NBC Teletext",          // optional; defaults to the table name
//       Program_Title: "", Tape_Type: "VHS", Tape_Speed: "SP", Notes: "",
//     },
//     contributorName,                         // required, becomes Recovered_By
//     contributorEmail,                        // optional
//     rawFile,                                 // File: .t34 for WST services, .t33 for NABTS
//     zipBlob,                                 // ZIP from JSZip.generateAsync({ type: "blob" }) or a File
//     pagesBlob,                               // optional, WST only: the viewer's pages JSON
//     extraImages,                             // optional File[] from a fallback "images" input, used only if the ZIP has none
//     turnstileToken: turnstile.getResponse(),
//     onProgress: msg => statusEl.textContent = msg,
//   });
//   // result.status: "queued" (publishes automatically) or "held" (Electra/Keyfax, waits for review)
//   // Files are stored as YYYY-MM-DD_[AFFILIATE_]NETWORK_SERVICE.zip/.t34/.t33 no matter what the contributor named them.
//
// Multi-sample queue: call submitSample once per sample, calling turnstile.reset() and getting a fresh token between them.

// ^ Keep in sync with "GALLERY_FILE_PATTERN" in "Index" JS
const GALLERY_FILE_PATTERN = /^(?:Record-\d+-\d+(?:-\d+)?-v[A-Za-z0-9]+(?:-\d+)?|Page-\d+-\d+|(?:P|Page-)\d{3}-[0-9A-F]{4}(?:-subpage-\d+)?(?:-version-\d+-of-\d+)?|\d{3}_[0-9A-F]{4}(?:_v\d+)?)\.(?:png|jpg|jpeg|gif)$/i;
const IMAGE_TYPES = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif" };
const IMAGE_UPLOAD_CONCURRENCY = 4;

// & Pull gallery images out of the ZIP
export async function findGalleryImages(zipBlob) {
    const zip = await JSZip.loadAsync(zipBlob);
    const images = [];
    zip.forEach((path, entry) => {
        if (entry.dir) return;
        const baseName = path.split("/").pop();
        if (!GALLERY_FILE_PATTERN.test(baseName)) return;
        images.push({
            path,
            type: IMAGE_TYPES[baseName.split(".").pop().toLowerCase()],
            getBlob: () => entry.async("uint8array"),
        });
    });
    return images;
}

export async function submitSample({
    dataset, fields, contributorName, contributorEmail,
    rawFile, zipBlob, pagesBlob, extraImages = [], turnstileToken, onProgress = () => { },
}) {

    // Find images before creating anything
    onProgress("Reading ZIP…");
    let images = await findGalleryImages(zipBlob);
    if (!images.length && extraImages.length) {
        images = extraImages
            .filter(file => GALLERY_FILE_PATTERN.test(file.name))
            .map(file => ({ path: file.name, type: file.type, getBlob: async () => file }));
    }

    onProgress("Creating submission…");
    const created = await call("/api/submissions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dataset, fields, contributorName, contributorEmail, turnstileToken }),
    });

    const auth = { "X-Upload-Token": created.uploadToken };
    const limit = created.maxUploadMB * 1024 * 1024;
    for (const blob of [rawFile, zipBlob, pagesBlob].filter(Boolean)) {
        if (blob.size > limit) throw new Error(`Files must be under ${created.maxUploadMB} MB each.`);
    }
    if (!rawFile.name.toLowerCase().endsWith(created.rawExtension)) {
        throw new Error(`This service needs a ${created.rawExtension} file.`);
    }
    if (images.length > created.maxImages) throw new Error(`Too many gallery images (max ${created.maxImages}).`);

    onProgress(`Uploading ${created.fileBase}${created.rawExtension}…`);
    await call(`/api/submissions/${created.id}/files/raw`, {
        method: "PUT", headers: { ...auth, "X-File-Name": rawFile.name }, body: rawFile,
    });

    onProgress(`Uploading ${created.fileBase}.zip…`);
    await call(`/api/submissions/${created.id}/files/zip`, {
        method: "PUT", headers: { ...auth, "X-File-Name": "upload.zip" }, body: zipBlob,
    });

    if (pagesBlob) {
        onProgress("Uploading viewer pages…");
        await call(`/api/submissions/${created.id}/files/pages`, {
            method: "PUT", headers: { ...auth, "X-File-Name": "pages.json" }, body: pagesBlob,
        });
    }

    // Gallery images, a few at a time
    let sent = 0;
    const queue = [...images];
    async function worker() {
        while (queue.length) {
            const image = queue.shift();
            const data = await image.getBlob();
            await call(`/api/submissions/${created.id}/images`, {
                method: "PUT",
                headers: { ...auth, "X-File-Path": image.path, "Content-Type": image.type || "application/octet-stream" },
                body: data,
            });
            onProgress(`Uploading gallery images… ${++sent} of ${images.length}`);
        }
    }
    await Promise.all(Array.from({ length: Math.min(IMAGE_UPLOAD_CONCURRENCY, images.length) }, worker));

    onProgress("Checking files…");
    const done = await call(`/api/submissions/${created.id}/complete`, { method: "POST", headers: auth });
    return { id: created.id, uploadToken: created.uploadToken, fileBase: created.fileBase, imageCount: images.length, status: done.status };
}

async function call(url, opts) {
    const res = await fetch(url, opts);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        const detail = data.details ? ` (${data.details.join(", ")})` : "";
        throw new Error((data.error || `Request failed (${res.status})`) + detail);
    }
    return data;
}
