/* SETTINGS */

// ^ Datasets whose submissions wait for approval instead of publishing automatically
// Set "requiresReview" to true to hold every sample of a service. Otherwise only samples whose contributor ticked
// "Have this sample reviewed" on the form are held (see "review_requested")
const SUBMISSION_SETTINGS = {
    electra: { requiresReview: false },
    keyfax: { requiresReview: false }
};

// ^ Form fields contributors fill in, keyed by column name. A field is only written to a table that has that column.
// Fields marked "forName" are always kept because they're part of the file name (e.g. "Affiliate" for an ExtraVision sample from a CBS affiliate)
const FORM_FIELDS = {
    Date: { required: true, pattern: /^\d{4}-\d{2}-\d{2}$/ },
    Network: { required: true, max: 80, forName: true },
    Affiliate: { max: 80, forName: true },
    Service_Name: { max: 80, forName: true },
    Program_Title: { max: 500 },
    Tape_Type: { max: 40 },
    Tape_Speed: { max: 20 },
    Notes: { max: 4000 }
};

// ^ Networks whose file names include the affiliate: "YYYY-MM-DD_AFFILIATE_NETWORK_SERVICE"
const AFFILIATE_NETWORKS = ["CBS", "NBC"];

// ^ How the "Month" column is stored: "name" (January) or "number" (1)
const MONTH_STYLE = "name";
const MONTH_NAMES = ["January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December"];

// ^ Must match "ZIP_ROOT" and "GALLERY_IMAGE_PREFIX" in index.js
const ZIP_ROOT = "";
const GALLERY_IMAGE_PREFIX = "gallery-images/";

// ^ Where a gallery's manifest is stored. Must match galleryKey() in index.js
const galleryManifestKey = identifier => `gallery/gallery-${identifier}.json`;

// ^ The NAT ID format: "NAT_" and 7 digits
const NAT_ID_PATTERN = /^NAT_[1-9]\d{6}$/;

// ^ Gallery image limits and accepted types
const MAX_IMAGES = 3000;
const MAX_IMAGE_MB = 10;
const IMAGE_EXTENSIONS = { ".png": "image/png" };

// ^ The gallery image used as the table's "Thumbnail", in order of preference ("vX" = any version).
// The first pattern that matches wins; if several images match it, the lowest-numbered one is used.
// If none match, the first image (in page/record order) is used
const THUMBNAIL_PATTERNS = [
    /^Record-0+-0+-v[A-Za-z0-9]+(?:-\d+)?\.png$/i,            // Record-000-000-vX (ExtraVision, NBC Teletext)
    /^Page-100-2\.png$/i,                                       // Page-100-2
    /^100_0000(?:_v\d+[a-z]?)?\.png$/i,                         // 100_0000, 100_0000_v1m
    /^P100-0000(?:-subpage-\d+)?\.png$/i,                       // P100-0000-subpage-X
    /^Page-100-0000(?:-version-\d+-of-\d+)?\.png$/i            // Page-100-0000-version-X-of-X
];

// ^ Publishing: give up after 3 failed attempts; a run that stops partway is retried after 30 minutes
const MAX_ATTEMPTS = 3;
const STUCK_MINUTES = 30;

// ^ A batch token (from one Turnstile check) lasts 60 minutes and covers up to 50 samples
const BATCH_MINUTES = 60;
const MAX_SAMPLES_PER_BATCH = 50;

// ^ Files over this size are sent in parts (Cloudflare refuses requests over 100 MB on the Free plan)
const SINGLE_UPLOAD_MAX_BYTES = 95 * 1024 * 1024;

// ^ Size of each part of a large upload. R2 needs every part but the last to be the same size (at least 5 MB)
const PART_SIZE_BYTES = 50 * 1024 * 1024;

// ^ The three single-file uploads and the content type each is saved with
const FILE_SLOTS = {
    raw: "application/octet-stream",
    zip: "application/zip",
    pages: "application/json; charset=utf-8"
};


/* ROUTER */

/*
* & Handle every /api/submissions* and /api/admin/sample-submissions* request. Returns null for any other path.
* options.galleryFilePattern: GALLERY_FILE_PATTERN from index.js (the image names the gallery accepts)
* options.isAdmin(request, env): admin check for signed-in accounts (index.js passes one built on auth.js getSessionUser()).
*   The ADMIN_KEY also works, for curl or scripts
*/
export async function handleSubmissions(request, env, ctx, tables, options = {}) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    const isPublicRoute = path === "/api/submissions" || path.startsWith("/api/submissions/");
    const isAdminRoute = path === "/api/admin/sample-submissions" || path.startsWith("/api/admin/sample-submissions/");

    if (!isPublicRoute && !isAdminRoute) return null;

    try {
        if (isAdminRoute) {
            // Either a signed-in admin (options.isAdmin, from auth.js) or the ADMIN_KEY
            const isAdmin = (options.isAdmin && await options.isAdmin(request, env)) || await hasAdminKey(request, env, url);

            if (!isAdmin) return jsonResponse({ error: "Unauthorized" }, 401);
            return await handleAdminRoutes(request, env, tables, url, options);
        }

        // POST /api/submissions/session
        if (path === "/api/submissions/session" && method === "POST") {
            return await startBatch(request, env);
        }

        // POST /api/submissions
        if (path === "/api/submissions" && method === "POST") {
            return await createSubmission(request, env, tables);
        }

        // Everything else is /api/submissions/<id>/...
        const match = path.match(/^\/api\/submissions\/([0-9a-f-]{36})(\/.*)?$/);
        if (!match) return jsonResponse({ error: "Not found" }, 404);

        const [, id, rest = ""] = match;
        const fileSlot = rest.match(/^\/files\/(raw|zip|pages)$/)?.[1];
        const [, partsSlot, partsAction = ""] = rest.match(/^\/files\/(raw|zip|pages)\/parts(\/complete)?$/) ?? [];

        if (rest === "" && method === "GET") return await getUploaderStatus(request, env, id);
        if (fileSlot && method === "PUT") return await uploadFile(request, env, tables, id, fileSlot);
        if (partsSlot) return await uploadFileInParts(request, env, tables, url, id, partsSlot, partsAction);
        if (rest === "/images" && method === "PUT") return await uploadImage(request, env, id, options);
        if (rest === "/complete" && method === "POST") return await completeSubmission(request, env, ctx, tables, id);

        return jsonResponse({ error: "Not found" }, 404);
    } catch (error) {
        console.error("Submissions error:", error);
        return jsonResponse({ error: "Server error" }, 500);
    }
}


/* DATASETS AND FILE NAMES */

// & Find a dataset that can take submissions (by key or table name), or null
function getSubmissionDataset(tables, datasetName) {
    const normalizedName = String(datasetName ?? "").trim().toLowerCase();

    const entry = Object.entries(tables).find(
        ([key, config]) => key.toLowerCase() === normalizedName || config.table.toLowerCase() === normalizedName
    );
    if (!entry) return null;

    const [key, config] = entry;

    // Only teletext tables with "IA_ID" and "Download_Link" columns can take submissions
    const canTakeSubmissions = config.type === "teletext"
        && config.columns.includes("IA_ID")
        && config.columns.includes("Download_Link");

    if (!canTakeSubmissions) return null;

    return {
        key,
        config,
        settings: SUBMISSION_SETTINGS[key] ?? {},
        // NABTS: the .t33. WST: a .t34, only when the contributor has no JSON ("t34_only")
        rawExtension: config.isNabts ? ".t33" : ".t34",

        // The file each format's viewer reads: NABTS = the raw .t33 ("raw"), WST = the final pages JSON ("pages")
        viewerSlot: config.isNabts ? "raw" : "pages"
    };
}

// & Service name from the form, or the table name with "_" turned into spaces (e.g. "NBC_Teletext" -> "NBC Teletext")
function getServiceName(metadata, config) {
    return metadata.Service_Name || config.table.replace(/_/g, " ");
}

// & Build the standard file name: "YYYY-MM-DD_AFFILIATE_NETWORK_SERVICE" (affiliate only for CBS/NBC), e.g. "1984-03-05_WLWT_NBC_NBC-Teletext"
function buildFileBase(metadata, config) {
    const parts = [metadata.Date];

    if (AFFILIATE_NETWORKS.includes(metadata.Network.toUpperCase())) {
        parts.push(metadata.Affiliate);
    }

    parts.push(metadata.Network, getServiceName(metadata, config));

    // Characters that can't be in a file name are removed, and spaces become hyphens ("NBC Teletext" -> "NBC-Teletext")
    return parts
        .map(value => String(value).replace(/[\/\\:*?"<>|\u0000-\u001F]/g, "").trim().replace(/\s+/g, "-"))
        .join("_");
}


/* PUBLIC ROUTES */

// & POST /api/submissions/session: one Turnstile check for the whole list of samples. Returns a signed batch token
async function startBatch(request, env) {
    const body = await request.json().catch(() => ({}));

    // The form's hidden "Leave this empty" field: only bots fill it in
    if (body.honeypot) return jsonResponse({ error: "Submission rejected" }, 400);

    const ip = request.headers.get("CF-Connecting-IP") || "";
    const passedTurnstile = await verifyTurnstile(env, body.turnstileToken, ip);
    if (!passedTurnstile) {
        return jsonResponse({ error: "The anti-spam check didn't pass. Please complete it again and resubmit." }, 403);
    }

    const batchId = crypto.randomUUID();
    const expires = Date.now() + BATCH_MINUTES * 60 * 1000;
    const payload = `${batchId}.${expires}`;
    const signature = await hmacHex(env, payload);

    return jsonResponse({ batchToken: `${payload}.${signature}`, maxSamples: MAX_SAMPLES_PER_BATCH });
}

// & POST /api/submissions: check the batch token and the form, then create the submission
async function createSubmission(request, env, tables) {
    let body;
    try {
        body = await request.json();
    } catch {
        return jsonResponse({ error: "Invalid JSON" }, 400);
    }

    const batchId = await readBatchToken(env, body.batchToken);
    if (!batchId) {
        return jsonResponse({ error: "This upload session has expired. Please reload the page and submit again." }, 403);
    }

    const batch = await env.DB.prepare(`SELECT COUNT(*) AS count FROM sample_submissions WHERE batch_id = ?`).bind(batchId).first();
    if (batch.count >= MAX_SAMPLES_PER_BATCH) {
        return jsonResponse({ error: `Up to ${MAX_SAMPLES_PER_BATCH} samples can be sent at once.` }, 429);
    }

    const dataset = getSubmissionDataset(tables, body.dataset);
    if (!dataset) return jsonResponse({ error: "This service doesn't accept submissions yet" }, 400);

    const { values, errors } = validateFields(dataset.config, body.fields || {});
    if (errors.length) return jsonResponse({ error: "Invalid fields", details: errors }, 400);

    // The uploader name is optional on the form; samples without one are credited as "Anonymous"
    const contributorName = cleanString(body.contributorName, 120) || "Anonymous";
    const contributorEmail = cleanString(body.contributorEmail, 254);

    // Reference code from the contributor's account log (My Submissions), if signed in
    const accountRef = cleanString(body.accountRef, 64);

    // The contributor ticked "Have this sample reviewed before it's added to the site"
    const reviewRequested = body.requestReview === true ? 1 : 0;

    // WST only: the contributor has no JSON and sends the T34 instead (always held, so the JSON can be made from it)
    const t34Only = !dataset.config.isNabts && body.t34Only === true ? 1 : 0;

    // WST only: the JSON is a session JSON, not the final pages JSON (always held: the viewer can't open a session)
    const sessionJson = !dataset.config.isNabts && !t34Only && body.jsonType === "session" ? 1 : 0;

    if (contributorEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contributorEmail)) {
        return jsonResponse({ error: "Invalid email" }, 400);
    }

    const id = crypto.randomUUID();
    const uploadToken = randomHex(32);
    const fileBase = buildFileBase(values, dataset.config);

    // Only a hash of the upload token is stored
    await env.DB.prepare(`
        INSERT INTO sample_submissions
            (id, dataset, status, upload_token_hash, contributor_name, contributor_email, account_ref, batch_id, metadata, file_base, review_requested, t34_only, session_json)
        VALUES (?, ?, 'uploading', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(
        id, dataset.key, await sha256Hex(uploadToken), contributorName, contributorEmail,
        accountRef, batchId, JSON.stringify(values), fileBase, reviewRequested, t34Only, sessionJson
    ).run();

    return jsonResponse({
        id,
        uploadToken,
        fileBase,
        // Which upload the viewer needs: "raw" (.t33) for NABTS, "pages" (.json) for WST
        viewerSlot: dataset.viewerSlot,
        maxUploadMB: getMaxUploadMB(env),
        maxImageMB: MAX_IMAGE_MB,
        maxImages: MAX_IMAGES
    }, 201);
}

// & PUT /api/submissions/<id>/files/<slot>
async function uploadFile(request, env, tables, id, slot) {
    const submission = await loadWithUploadToken(request, env, id);
    if (submission instanceof Response) return submission;

    if (submission.status !== "uploading") {
        return jsonResponse({ error: "Submission is no longer accepting files" }, 409);
    }

    return saveFile(request, env, tables, submission, slot);
}

/*
* & Large files, sent in parts of PART_SIZE_BYTES (each request stays under Cloudflare's 100 MB limit):
*   POST /api/submissions/<id>/files/<slot>/parts                         Start ("X-File-Name", "X-File-Size", "X-Content-Encoding")
*   PUT  /api/submissions/<id>/files/<slot>/parts?uploadId=<id>&part=<n>  One part (1, 2, 3...)
*   POST /api/submissions/<id>/files/<slot>/parts/complete?uploadId=<id>  Finish: {"parts": [{"partNumber", "etag"}, ...]}
*/
async function uploadFileInParts(request, env, tables, url, id, slot, action) {
    const submission = await loadWithUploadToken(request, env, id);
    if (submission instanceof Response) return submission;

    if (submission.status !== "uploading") {
        return jsonResponse({ error: "Submission is no longer accepting files" }, 409);
    }

    return handleFileParts(request, env, tables, url, submission, slot, action);
}

// & The steps of a multipart upload (also used by the admin routes)
async function handleFileParts(request, env, tables, url, submission, slot, action) {
    const dataset = getSubmissionDataset(tables, submission.dataset);
    if (!dataset) return jsonResponse({ error: "Dataset no longer accepts submissions" }, 400);

    const method = request.method;
    const maxBytes = getMaxUploadMB(env) * 1024 * 1024;

    // Start: check the file like a normal upload, then create the upload in R2
    if (action === "" && method === "POST") {
        const size = Number(request.headers.get("X-File-Size"));
        if (!size) return jsonResponse({ error: "X-File-Size required" }, 411);

        const target = checkUpload(env, dataset, submission, slot, request.headers, size);
        if (target instanceof Response) return target;

        const upload = await env.INCOMING.createMultipartUpload(target.key, { httpMetadata: target.httpMetadata });
        return jsonResponse({ uploadId: upload.uploadId, partSize: PART_SIZE_BYTES }, 201);
    }

    // The key isn't sent by the browser: it's the same one checkUpload() gave when the upload started
    const uploadId = url.searchParams.get("uploadId") || "";
    if (!uploadId) return jsonResponse({ error: "uploadId required" }, 400);

    const { key } = uploadTarget(dataset, submission, slot);
    const upload = env.INCOMING.resumeMultipartUpload(key, uploadId);

    // One part
    if (action === "" && method === "PUT") {
        const partNumber = Number(url.searchParams.get("part"));
        const size = Number(request.headers.get("Content-Length"));

        if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > Math.ceil(maxBytes / PART_SIZE_BYTES)) {
            return jsonResponse({ error: "Invalid part number" }, 400);
        }
        if (!size) return jsonResponse({ error: "Content-Length required" }, 411);
        if (size > PART_SIZE_BYTES) return jsonResponse({ error: "Part too large" }, 413);

        try {
            const part = await upload.uploadPart(partNumber, request.body);
            return jsonResponse({ partNumber: part.partNumber, etag: part.etag });
        } catch (error) {
            return jsonResponse({ error: `Part ${partNumber} failed: ${error.message}` }, 400);
        }
    }

    // Finish: join the parts into one file, then record it like a normal upload
    if (action === "/complete" && method === "POST") {
        const body = await request.json().catch(() => ({}));
        const parts = Array.isArray(body.parts)
            ? body.parts.map(part => ({ partNumber: Number(part.partNumber), etag: String(part.etag ?? "") }))
            : [];
        if (!parts.length) return jsonResponse({ error: "parts required" }, 400);

        let object;
        try {
            object = await upload.complete(parts);
        } catch (error) {
            return jsonResponse({ error: `Upload couldn't be finished: ${error.message}` }, 400);
        }

        if (object.size > maxBytes) {
            await env.INCOMING.delete(key);
            return jsonResponse({ error: `File too large (max ${getMaxUploadMB(env)} MB)` }, 413);
        }

        return await recordFile(env, submission, slot, key, object.size);
    }

    return jsonResponse({ error: "Not found" }, 404);
}

/*
* & Check an upload before it's saved. Returns a Response (the error) or where to save it: { key, httpMetadata }.
* The uploaded name only decides the file type. Raw and ZIP files always get the standard name.
* The WST JSON may be sent gzip-compressed ("X-Content-Encoding: gzip"). It's stored compressed and served that way to the viewer
*/
function checkUpload(env, dataset, submission, slot, headers, size) {
    const maxMB = getMaxUploadMB(env);
    if (size > maxMB * 1024 * 1024) return jsonResponse({ error: `File too large (max ${maxMB} MB)` }, 413);

    const extension = getExtension(headers.get("X-File-Name") || "");
    const encoding = (headers.get("X-Content-Encoding") || "").toLowerCase();

    if (slot === "raw" && !dataset.config.isNabts && !submission.t34_only) {
        return jsonResponse({ error: "WST samples are sent as a JSON. To send the T34 instead, tick \"I don't have a JSON\"" }, 400);
    }
    if (slot === "raw" && extension !== dataset.rawExtension) {
        return jsonResponse({ error: `Raw file must be a ${dataset.rawExtension} file` }, 400);
    }
    if (slot === "zip" && extension !== ".zip") {
        return jsonResponse({ error: "Decoded file must be a .zip" }, 400);
    }
    if (slot === "pages" && dataset.config.isNabts) {
        return jsonResponse({ error: "The JSON is only used for WST services" }, 400);
    }
    if (slot === "pages" && extension !== ".json") {
        return jsonResponse({ error: "The WST file must be .json" }, 400);
    }
    if (encoding && !(encoding === "gzip" && slot === "pages")) {
        return jsonResponse({ error: "Only the WST JSON can be sent compressed (gzip)" }, 400);
    }

    const { key } = uploadTarget(dataset, submission, slot);
    return {
        key,
        httpMetadata: { contentType: FILE_SLOTS[slot], ...(encoding ? { contentEncoding: "gzip" } : {}) }
    };
}

// & Where a slot's file is saved in "INCOMING": "submissions/<id>/<slot>/<file name>"
function uploadTarget(dataset, submission, slot) {
    const extension = { raw: dataset.rawExtension, zip: ".zip", pages: ".json" }[slot];
    const fileName = slot === "pages" ? "pages.json" : `${submission.file_base}${extension}`;
    return { fileName, key: `submissions/${submission.id}/${slot}/${fileName}` };
}

// & Save the raw file, ZIP, or WST JSON into "INCOMING" in one request (also used by the admin "replace file" route)
async function saveFile(request, env, tables, submission, slot) {
    const dataset = getSubmissionDataset(tables, submission.dataset);
    if (!dataset) return jsonResponse({ error: "Dataset no longer accepts submissions" }, 400);

    const size = Number(request.headers.get("Content-Length"));
    if (!size) return jsonResponse({ error: "Content-Length required" }, 411);
    if (size > SINGLE_UPLOAD_MAX_BYTES) {
        return jsonResponse({ error: "Files over 95 MB have to be sent in parts (/parts)" }, 413);
    }

    const target = checkUpload(env, dataset, submission, slot, request.headers, size);
    if (target instanceof Response) return target;

    await env.INCOMING.put(target.key, request.body, { httpMetadata: target.httpMetadata });
    return await recordFile(env, submission, slot, target.key, size);
}

// & Record a saved file on the submission, and remove the file it replaces
async function recordFile(env, submission, slot, key, size) {
    const previousKey = submission[`${slot}_key`];
    if (previousKey && previousKey !== key) await env.INCOMING.delete(previousKey);

    const fileName = key.split("/").pop();
    await updateSubmission(env, submission.id, {
        [`${slot}_key`]: key,
        [`${slot}_name`]: fileName,
        [`${slot}_size`]: size
    });

    return jsonResponse({ ok: true, slot, fileName, size });
}

// & PUT /api/submissions/<id>/images
async function uploadImage(request, env, id, options) {
    const submission = await loadWithUploadToken(request, env, id);
    if (submission instanceof Response) return submission;

    if (submission.status !== "uploading") {
        return jsonResponse({ error: "Submission is no longer accepting files" }, 409);
    }

    return saveImage(request, env, submission, options);
}

// & Save one gallery image into "INCOMING" (also used by the admin "replace image" route)
async function saveImage(request, env, submission, options) {
    const size = Number(request.headers.get("Content-Length"));

    if (!size) return jsonResponse({ error: "Content-Length required" }, 411);
    if (size > MAX_IMAGE_MB * 1024 * 1024) return jsonResponse({ error: `Image too large (max ${MAX_IMAGE_MB} MB)` }, 413);

    const relativePath = safeRelativePath(request.headers.get("X-File-Path") || "");
    if (!relativePath) return jsonResponse({ error: "Invalid image path" }, 400);

    const fileName = relativePath.split("/").pop();
    const extension = getExtension(fileName);

    if (!IMAGE_EXTENSIONS[extension]) {
        return jsonResponse({ error: "Images must be PNG" }, 400);
    }
    if (options.galleryFilePattern && !options.galleryFilePattern.test(fileName)) {
        return jsonResponse({ error: `${fileName} doesn't match the gallery's page naming` }, 400);
    }

    const key = `submissions/${submission.id}/images/${relativePath}`;
    const alreadyUploaded = await env.INCOMING.head(key);

    if (!alreadyUploaded && submission.images_count >= MAX_IMAGES) {
        return jsonResponse({ error: `Too many images (max ${MAX_IMAGES})` }, 400);
    }

    await env.INCOMING.put(key, request.body, { httpMetadata: { contentType: IMAGE_EXTENSIONS[extension] } });

    // Only count new images, not replacements
    if (!alreadyUploaded) {
        await env.DB.prepare(`
            UPDATE sample_submissions
            SET images_count = images_count + 1, updated_at = datetime('now')
            WHERE id = ?
        `).bind(submission.id).run();
    }

    return jsonResponse({ ok: true, path: relativePath });
}

// & POST /api/submissions/<id>/complete: check the files, then queue the submission (or hold it for review)
async function completeSubmission(request, env, ctx, tables, id) {
    const submission = await loadWithUploadToken(request, env, id);
    if (submission instanceof Response) return submission;

    // Already completed
    if (submission.status !== "uploading") return jsonResponse({ status: submission.status });

    // A ZIP isn't needed yet when the sample will be reviewed by you: a T34 sent without a JSON hasn't been decoded,
    // and a contributor who asks for a review (or sends a session JSON) may leave the ZIP out. You add the ZIP before approving
    const isReviewed = submission.t34_only || submission.review_requested || submission.session_json;
    const check = await checkFiles(env, submission, getSubmissionDataset(tables, submission.dataset), { requireZip: !isReviewed });
    if (!check.ok) return jsonResponse({ error: check.error }, 400);

    const dataset = getSubmissionDataset(tables, submission.dataset);
    // Held for review if the service always needs it, or the contributor asked for it
    // (A T34 without a JSON, or a session JSON, is always held: the final pages JSON has to be made first)
    const status = dataset.settings.requiresReview || isReviewed ? "held" : "queued";

    await updateSubmission(env, id, { status, zip_entries: JSON.stringify(check.entries) });

    const metadata = JSON.parse(submission.metadata);
    const serviceName = getServiceName(metadata, dataset.config);

    // Samples that publish automatically get their NAT ID now, so the alerts can include it.
    // Held samples get theirs when they publish, and are only announced publicly then
    let natId = null;
    if (status === "queued") {
        try {
            natId = await createNatId(env, tables);
            await updateSubmission(env, id, { nat_id: natId });
        } catch (error) {
            // Not fatal: publishing creates the NAT ID if this didn't
            console.error(`Couldn't reserve a NAT ID for ${id}:`, error);
        }
    }

    // Why the sample is held: the contributor asked (the WST "Have this sample reviewed" checkbox), or the service always is
    const reviewNotice = status !== "held" ? null
        : submission.t34_only
            ? "⚠️ T34 ONLY: The contributor doesn't have a JSON or a ZIP. Make the final pages JSON and the ZIP from the T34, upload them (and the gallery images), then approve:\n" +
            `GET  /api/admin/sample-submissions/${id}/files/raw    (the T34)\n` +
            `node tools/finish-sample.mjs ${id} --json <pages.json> --zip <sample.zip>`
            : submission.session_json
                ? `⚠️ SESSION JSON: The contributor sent the editor's session JSON, which the viewer can't open. Export the final pages JSON from it${submission.zip_key ? "" : " and make the ZIP"}, upload ${submission.zip_key ? "it" : "them"}, then approve:\n` +
                `GET  /api/admin/sample-submissions/${id}/files/pages  (the session JSON)\n` +
                `node tools/finish-sample.mjs ${id} --json <pages.json>${submission.zip_key ? "" : " --zip <sample.zip>"}`
                : submission.review_requested && !submission.zip_key
                    ? "⚠️ REVIEW REQUESTED (NO ZIP): The contributor asked for this sample to be checked, and didn't send a ZIP. Make the ZIP, upload it (and the gallery images), then approve:\n" +
                    `GET  /api/admin/sample-submissions/${id}/files/pages  (the final pages JSON)\n` +
                    `node tools/finish-sample.mjs ${id} --zip <sample.zip>`
                    : submission.review_requested
                        ? "⚠️ REVIEW REQUESTED: The contributor asked for this sample to be checked before it's added to the site. It won't be published until you approve it."
                        : "⚠️ REVIEW NEEDED: Every sample of this service is held for review. It won't be published until you approve it.";

    const details = [
        reviewNotice,
        reviewNotice ? "" : null,
        `File name: ${submission.file_base}`,
        `Service: ${serviceName}`,
        `Date: ${metadata.Date}`,
        `Program: ${metadata.Program_Title || "(none)"}`,
        `Tape: ${[metadata.Tape_Type, metadata.Tape_Speed].filter(Boolean).join(" ") || "(none)"}`,
        `Recovered by: ${submission.contributor_name}${submission.contributor_email ? ` (${submission.contributor_email})` : ""}`,
        `Gallery images: ${submission.images_count}`,
        metadata.Notes ? `Notes: ${metadata.Notes}` : null,
        "",
        status === "held"
            ? "This sample is waiting for your review. Download it, then approve or reject it:"
            : submission.images_count > 0
                ? "This image gallery will be published automatically within a few minutes."
                : "This sample will be published automatically within a few minutes.",
        natId ? `NAT ID: ${natId}` : null,
        `Submission ID: ${id}`,
        status === "held" && !submission.t34_only && !submission.session_json && submission.zip_key ? `GET  /api/admin/sample-submissions/${id}/files/${dataset.viewerSlot}  (and /files/zip)` : null,
        status === "held" && !submission.t34_only && !submission.session_json && submission.zip_key ? `POST /api/admin/sample-submissions/${id}/approve  {"columns": {"Cleaned": "Yes"}}` : null
    ].filter(line => line !== null).join("\n");

    ctx.waitUntil(notify(env,
        `New ${serviceName} submission${status !== "held" ? ""
            : submission.t34_only ? " (T34 only, needs JSON)"
                : submission.session_json ? " (session JSON, needs pages JSON)"
                    : submission.review_requested && !submission.zip_key ? " (review requested, needs ZIP)"
                        : submission.review_requested ? " (review requested)" : " (needs review)"}: ${submission.file_base}`,
        details
    ));

    return jsonResponse({ status });
}

// & GET /api/submissions/<id>: status for the uploader (the NAT ID is included once published)
async function getUploaderStatus(request, env, id) {
    const submission = await loadWithUploadToken(request, env, id);
    if (submission instanceof Response) return submission;

    return jsonResponse({
        status: submission.status,
        natId: submission.status === "published" ? submission.nat_id : null
    });
}

// & Make sure the viewer file (NABTS: .t33, WST: the JSON, or .t34 if "t34_only") and the ZIP were uploaded, and the ZIP can be read.
// |requireZip| is false only when a T34-only sample is completed: it has no ZIP until you add one
async function checkFiles(env, submission, dataset, { requireZip = true } = {}) {
    const isNabts = dataset.config.isNabts;

    // NABTS: the .t33. WST: the JSON (final pages or session), or the .t34 when the contributor has no JSON
    const usesRaw = isNabts || submission.t34_only;
    const viewerKey = usesRaw ? submission.raw_key : submission.pages_key;
    const viewerName = isNabts ? "T33 file" : submission.t34_only ? "T34 file" : "WST JSON";

    if (!viewerKey) return { ok: false, error: `The ${viewerName} is required` };
    if (requireZip && !submission.zip_key) return { ok: false, error: `Both the ${viewerName} and the ZIP are required` };

    const viewerFile = await env.INCOMING.head(viewerKey);
    const zip = submission.zip_key ? await env.INCOMING.head(submission.zip_key) : null;

    if (!viewerFile || (submission.zip_key && !zip)) return { ok: false, error: "Upload missing, please try again" };
    if (viewerFile.size === 0) return { ok: false, error: `The ${viewerName} is empty` };

    // The browser checks the whole JSON before uploading. Here only its first bytes are read:
    // parsing a large file in the Worker could go over the free plan's CPU limit
    if (!isNabts && submission.pages_key) {
        const text = (await readJsonStart(env.INCOMING, submission.pages_key)).replace(/^\uFEFF/, "").trimStart();
        if (!text.startsWith("{")) return { ok: false, error: "The WST file isn't a JSON export from the WST Teletext Editor" };
    }

    // No ZIP yet (T34 only)
    if (!zip) return { ok: true, entries: [] };

    let entries;
    try {
        entries = await listZipEntries(env.INCOMING, submission.zip_key, zip.size);
    } catch (error) {
        return { ok: false, error: `ZIP could not be read: ${error.message}` };
    }

    if (!entries.length) return { ok: false, error: "ZIP is empty" };
    if (entries.some(name => name.includes("..") || name.startsWith("/"))) {
        return { ok: false, error: "ZIP contains unsafe paths" };
    }

    return { ok: true, entries };
}


/* RENAMING */

/*
* & POST /api/admin/sample-submissions/<id>/rename-nat-id   {"natId": "NAT_1234567"} or {} for a random free ID
* Only for samples published through the submission form. The work happens in the cron runs (see renameStep),
* because a big gallery has too many images to move in one request
*/
async function startRename(request, env, tables, submission) {
    if (submission.status !== "published" || !submission.nat_id) {
        return jsonResponse({ error: `Only published samples can be renamed (this one is ${submission.status})` }, 409);
    }

    const body = await request.json().catch(() => ({}));
    const requested = typeof body.natId === "string" ? body.natId.trim().toUpperCase() : "";

    if (requested && !NAT_ID_PATTERN.test(requested)) {
        return jsonResponse({ error: "The new NAT ID must be NAT_ followed by 7 digits (not starting with 0)" }, 400);
    }
    if (requested && !(await isNatIdFree(env, tables, requested))) {
        return jsonResponse({ error: `${requested} is already in use` }, 409);
    }

    const natId = requested || await createNatId(env, tables);

    // Claim it, so two requests can't start a rename at once
    const claim = await env.DB.prepare(`
        UPDATE sample_submissions
        SET status = 'renaming', rename_from = nat_id, rename_to = ?, error = NULL, updated_at = datetime('now')
        WHERE id = ? AND status = 'published'
    `).bind(natId, submission.id).run();

    if (!claim.meta.changes) return jsonResponse({ error: "This sample is already being renamed" }, 409);

    return jsonResponse({ status: "renaming", from: submission.nat_id, to: natId });
}

/*
* & One run's worth of a rename. Each step can be repeated safely if a run stops partway:
*   1. Gallery images: "gallery-images/<old>/..." -> "gallery-images/<new>/..." (one batch per run, like publishing)
*   2. The ZIP in "ZIPS" and the .json/.t33 in "TELETEXT"
*   3. The dataset row: IA_ID, NABTS_Stream, Download_Link, Thumbnail, Teletext_Sample
*   4. The gallery manifest: a new one under the new ID, and the old one removed
*   5. The submission: nat_id = new ID, back to "published"
* Returns true when the rename is finished
*/
async function renameStep(env, tables, submission, options) {
    const dataset = getSubmissionDataset(tables, submission.dataset);
    if (!dataset) throw new Error(`Dataset ${submission.dataset} not found`);

    const { key, config } = dataset;
    const from = submission.rename_from;
    const to = submission.rename_to;

    // 1. Gallery images. Moved images leave the old folder, so the listing always starts from the top
    const batchSize = Number(env.IMAGE_BATCH_SIZE) || 15;
    const listing = await env.GALLERY.list({ prefix: `${GALLERY_IMAGE_PREFIX}${from}/`, limit: batchSize });
    for (const object of listing.objects) {
        await moveObject(env.GALLERY, object.key, `${GALLERY_IMAGE_PREFIX}${to}/${object.key.slice(`${GALLERY_IMAGE_PREFIX}${from}/`.length)}`);
    }
    if (listing.objects.length) return false;

    // 2. ZIP and viewer file
    const zipFolder = config.zipFolder ?? key;
    await moveObject(env.ZIPS,
        [ZIP_ROOT, zipFolder, `${from}.zip`].filter(Boolean).join("/"),
        [ZIP_ROOT, zipFolder, `${to}.zip`].filter(Boolean).join("/"));

    const teletextFolder = config.r2Folder ?? key;
    const extension = config.isNabts ? "t33" : "json";
    await moveObject(env.TELETEXT, `${teletextFolder}/${from}.${extension}`, `${teletextFolder}/${to}.${extension}`);

    // 3. The row. Only while it still has the old IA_ID, so a repeated run doesn't change it twice
    const linkColumns = ["IA_ID", "NABTS_Stream", "Download_Link", "Thumbnail", "Teletext_Sample"]
        .filter(column => config.columns.includes(column));
    await env.DB.prepare(`
        UPDATE ${config.table}
        SET ${linkColumns.map(column => `${column} = REPLACE(${column}, ?, ?)`).join(", ")}
        WHERE ${config.idField} = ? AND IA_ID = ?
    `).bind(...linkColumns.flatMap(() => [from, to]), submission.dataset_row_id, from).run();

    // 4. Gallery manifest
    if (submission.images_count > 0 && options.generateGalleryManifest) {
        await options.generateGalleryManifest(env, to);
    }
    await env.GALLERY.delete(galleryManifestKey(from));

    // 5. Done
    await env.DB.prepare(`
        UPDATE sample_submissions
        SET status = 'published', nat_id = ?, rename_from = NULL, rename_to = NULL, error = NULL, updated_at = datetime('now')
        WHERE id = ?
    `).bind(to, submission.id).run();

    await notify(env, `Renamed ${submission.file_base}: ${from} → ${to}`,
        `${submission.file_base} is now ${to} (was ${from}). Its files, gallery, and table row were updated.\n` +
        `The old "Now Available" post on Discord still shows ${from}.\nSubmission ID: ${submission.id}`);
    return true;
}

// & Move an R2 object to a new key in the same bucket, keeping its content type, download name, and compression.
// A missing source means it was already moved (or never existed), so it's skipped
async function moveObject(bucket, fromKey, toKey) {
    const object = await bucket.get(fromKey);
    if (!object) return;

    await bucket.put(toKey, object.body, { httpMetadata: object.httpMetadata, customMetadata: object.customMetadata });
    await bucket.delete(fromKey);
}


/* PUBLISHING (CRON) */

/*
* & Publish the oldest queued submission. Called by the cron trigger in index.js.
* One submission per run keeps each run under the Worker's subrequest limit.
* options.generateGalleryManifest(env, identifier): from index.js
*/
export async function processSubmissionQueue(env, tables, options = {}) {

    // Put back any submission whose run stopped partway
    await env.DB.prepare(`
        UPDATE sample_submissions
        SET status = 'queued', updated_at = datetime('now')
        WHERE status = 'processing' AND updated_at < datetime('now', ?)
    `).bind(`-${STUCK_MINUTES} minutes`).run();

    // Take turns: the one waiting longest goes next. A sample with a big gallery goes to the back after each batch of images,
    // so it no longer holds up every sample submitted after it
    // A NAT ID rename in progress gets one step per run, alongside publishing
    const renaming = await env.DB.prepare(`
        SELECT * FROM sample_submissions WHERE status = 'renaming' ORDER BY updated_at LIMIT 1
    `).first();

    if (renaming) {
        try {
            const finished = await renameStep(env, tables, renaming, options);
            if (!finished) await updateSubmission(env, renaming.id, { error: null });
        } catch (error) {
            // Tried again on the next run; the error shows on the submission meanwhile
            console.error(`Renaming ${renaming.id} failed:`, error);
            await updateSubmission(env, renaming.id, { error: `Rename: ${String(error.message || error)}`.slice(0, 2000) });
        }
    }

    const next = await env.DB.prepare(`
        SELECT id FROM sample_submissions
        WHERE status = 'queued'
        ORDER BY updated_at, created_at
        LIMIT 1
    `).first();

    if (!next) return;

    // Claim it, so two overlapping runs never publish the same submission
    const claim = await env.DB.prepare(`
        UPDATE sample_submissions
        SET status = 'processing', attempts = attempts + 1, updated_at = datetime('now')
        WHERE id = ? AND status = 'queued'
    `).bind(next.id).run();

    if (!claim.meta.changes) return;

    const submission = await getSubmission(env, next.id);

    try {
        const { natId, done } = await publish(env, tables, submission, options);

        if (done) {
            await env.DB.prepare(`
                UPDATE sample_submissions
                SET status = 'published', error = NULL, published_at = datetime('now'), updated_at = datetime('now')
                WHERE id = ?
            `).bind(submission.id).run();

            // In a shared channel the announcement card below covers this, so it only goes by email there
            await notify(env, `Published ${submission.file_base} as ${natId}`,
                `${submission.file_base} is now on the site as ${natId}.\nSubmission ID: ${submission.id}`,
                { discord: !sharesOneChannel(env) });
            await announcePublished(env, tables, submission, natId);
            return;
        }

        // More gallery images to copy: back in the queue for the next run, without using up an attempt
        await env.DB.prepare(`
            UPDATE sample_submissions
            SET status = 'queued', attempts = attempts - 1, error = NULL, updated_at = datetime('now')
            WHERE id = ?
        `).bind(submission.id).run();

    } catch (error) {
        console.error(`Publishing ${submission.id} failed:`, error);

        const giveUp = submission.attempts >= MAX_ATTEMPTS;
        await updateSubmission(env, submission.id, {
            status: giveUp ? "failed" : "queued",
            error: String(error.message || error).slice(0, 2000)
        });

        if (giveUp) {
            await notify(env, `Submission FAILED: ${submission.file_base}`,
                `Publishing failed after ${submission.attempts} attempts.\n\nError: ${error.message}\n\n` +
                `Submission ID: ${submission.id}\nFix the problem, then retry with: POST /api/admin/sample-submissions/${submission.id}/retry`);
        }
    }
}

/*
* & Publish one submission. Each step records when it's done, so a retry skips finished steps (no duplicate rows).
* Returns { natId, done }. "done" is false when gallery images are still left to copy.
*/
async function publish(env, tables, submission, options) {
    const dataset = getSubmissionDataset(tables, submission.dataset);
    if (!dataset) throw new Error(`Dataset ${submission.dataset} no longer accepts submissions`);

    const { key, config } = dataset;
    const metadata = JSON.parse(submission.metadata);

    // 1. NAT ID. Stored as the row's "IA_ID", so no "sample_ids" mapping is needed
    let natId = submission.nat_id;
    if (!natId) {
        natId = await createNatId(env, tables);
        await updateSubmission(env, submission.id, { nat_id: natId });
    }

    // 2. ZIP -> "ZIPS" bucket, at the key /api/download/ reads ("<dataset folder>/<NAT ID>.zip").
    //    Downloads keep the standard file name
    if (!submission.zips_copied) {
        const folder = config.zipFolder ?? key;
        const zipKey = [ZIP_ROOT, folder, `${natId}.zip`].filter(Boolean).join("/");

        await copyObject(env.INCOMING, submission.zip_key, env.ZIPS, zipKey, {
            contentType: "application/zip",
            contentDisposition: `attachment; filename="${submission.zip_name.replace(/"/g, "")}"`
        });
        await updateSubmission(env, submission.id, { zips_copied: 1 });
    }

    // 3. Stream/pages -> "TELETEXT" bucket, so the viewer can open the sample as soon as it's published
    //    NABTS: "<r2Folder>/<NAT ID>.t33" (NABTS_Stream = NAT ID)
    //    WST:   "<r2Folder>/<NAT ID>.json" (the final pages JSON)
    if (!submission.teletext_copied) {
        const folder = config.r2Folder ?? key;

        if (config.isNabts) {
            await copyObject(env.INCOMING, submission.raw_key, env.TELETEXT, `${folder}/${natId}.t33`,
                { contentType: "application/octet-stream" });
        } else if (submission.pages_key) {
            await copyObject(env.INCOMING, submission.pages_key, env.TELETEXT, `${folder}/${natId}.json`,
                { contentType: "application/json; charset=utf-8" });
        }
        await updateSubmission(env, submission.id, { teletext_copied: 1 });
    }

    // 4. Gallery images -> "GALLERY" bucket, one batch per run. These come before the row, so the sample stays off the
    //    site until its whole gallery is in place
    if (submission.images_count > 0 && !submission.images_copied) {
        const finished = await copyGalleryImageBatch(env, submission, natId);
        if (!finished) return { natId, done: false };

        await updateSubmission(env, submission.id, { images_copied: 1 });
    }

    // 5. Dataset row (with its thumbnail): the sample appears on the site from here.
    //    The manifest (6) comes right after, in the same run, because it reads its details from this row
    if (!submission.dataset_row_id) {
        const thumbnail = await getThumbnailUrl(env, submission, natId);
        const rowId = await insertDatasetRow(env, dataset, submission, metadata, natId, thumbnail);
        await updateSubmission(env, submission.id, { dataset_row_id: rowId });
    }

    // 6. Gallery manifest
    if (submission.images_count > 0 && !submission.gallery_built) {
        if (!options.generateGalleryManifest) {
            throw new Error("generateGalleryManifest wasn't passed to processSubmissionQueue");
        }

        await options.generateGalleryManifest(env, natId);
        await updateSubmission(env, submission.id, { gallery_built: 1 });
    }

    return { natId, done: true };
}

// & Add the sample's row to its dataset table and return the new row's ID (UUID v4)
async function insertDatasetRow(env, dataset, submission, metadata, natId, thumbnail) {
    const { key, config } = dataset;
    const [year, month] = metadata.Date.split("-");
    const rowId = crypto.randomUUID();
    const siteOrigin = getSiteOrigin(env);

    // Year and Month are strings: D1 sends JS numbers as REAL, which would store "1984.0" in a TEXT column
    const values = {
        ...metadata,
        [config.idField]: rowId,
        Year: year,
        Month: MONTH_STYLE === "number" ? String(Number(month)) : MONTH_NAMES[Number(month) - 1],
        Service_Name: getServiceName(metadata, config),
        Recovered_By: submission.contributor_name,
        IA_ID: natId,

        // The site's own download route, which serves the ZIP from "ZIPS".
        // "Download_Link" must be filled in, because "sampleCondition" uses it to count the sample as available
        Download_Link: `${siteOrigin}/api/download/${key}/${natId}`,
        Date_Added: easternTimestamp(),
        ...(thumbnail ? { Thumbnail: thumbnail } : {}),
        ...(config.isNabts ? { NABTS_Stream: natId } : {}),

        // WST: the link to the sample in the site's teletext viewer. The site lists the sample only when this is filled in
        ...(teletextViewerLink(env, key, config, submission, natId)),

        // Columns you set when approving (e.g. "Cleaned", or a different "Thumbnail")
        ...JSON.parse(submission.row_overrides || "{}")
    };

    // Empty fields in NOT NULL columns (e.g. "Notes" in some tables): left out if the column has a default, otherwise saved as ""
    const tableInfo = await env.DB.prepare(`PRAGMA table_info(${config.table})`).all();
    for (const column of tableInfo.results ?? []) {
        if (!column.notnull || (values[column.name] !== null && values[column.name] !== undefined)) continue;
        if (column.dflt_value !== null) delete values[column.name];
        else if (config.columns.includes(column.name)) values[column.name] = "";
    }

    // Only the columns this table has
    const columns = config.columns.filter(column => values[column] !== undefined);
    const placeholders = columns.map(() => "?").join(", ");

    await env.DB.prepare(`
        INSERT INTO ${config.table} (${columns.join(", ")})
        VALUES (${placeholders})
    `).bind(...columns.map(column => values[column])).run();

    return rowId;
}

// ^ The site's two teletext viewers, by format ("{dataset}" and "{id}" are filled in)
const VIEWER_PATHS = {
    WST: "/html/wst-viewer?service={dataset}&sample={id}",
    NABTS: "/html/nabts-viewer?service={dataset}&sample={id}"
};

// & { Teletext_Sample: "<viewer link>" } for the sample's table row, or {} when the table has no such column, or a WST
// & sample has no JSON. WST samples link to the WST viewer, NABTS samples (NBC Teletext, ExtraVision) to the NABTS viewer
function teletextViewerLink(env, key, config, submission, natId) {
    if (!config.columns.includes("Teletext_Sample")) return {};
    if (!config.isNabts && !submission.pages_key) return {};

    const path = VIEWER_PATHS[config.isNabts ? "NABTS" : "WST"];
    return {
        Teletext_Sample: `${getSiteOrigin(env)}${path}`
            .replaceAll("{dataset}", encodeURIComponent(key))
            .replaceAll("{id}", encodeURIComponent(natId))
    };
}

// & Full URL of the sample's thumbnail image (see THUMBNAIL_PATTERNS), or null if it has no gallery images.
// The image is copied to "GALLERY" in step 4, before the row is added, so the link works as soon as the sample shows
async function getThumbnailUrl(env, submission, natId) {
    if (!submission.images_count) return null;

    const prefix = `submissions/${submission.id}/images/`;
    const paths = [];
    let cursor;

    do {
        const listing = await env.INCOMING.list({ prefix, cursor, limit: 1000 });
        listing.objects.forEach(object => paths.push(object.key.slice(prefix.length)));
        cursor = listing.truncated ? listing.cursor : undefined;
    } while (cursor);

    const chosen = chooseThumbnail(paths);
    if (!chosen) return null;

    // Same path the gallery uses: /files/gallery-images/<NAT ID>/<ZIP name>/<path inside the ZIP>, each part URL-encoded
    const siteOrigin = getSiteOrigin(env);
    const parts = [GALLERY_IMAGE_PREFIX.replace(/\/$/, ""), natId, galleryFolderName(submission), ...chosen.split("/")];
    return `${siteOrigin}/files/${parts.map(part => encodeURIComponent(part)).join("/")}`;
}

// & Pick the thumbnail from a list of image paths. Images are sorted in page/record order ("Page-100-2" before "Page-100-10")
export function chooseThumbnail(paths) {
    const fileName = path => path.split("/").pop();
    const sorted = [...paths].sort((a, b) =>
        fileName(a).localeCompare(fileName(b), undefined, { numeric: true, sensitivity: "base" }));

    for (const pattern of THUMBNAIL_PATTERNS) {
        const match = sorted.find(path => pattern.test(fileName(path)));
        if (match) return match;
    }

    return sorted[0] ?? null;
}

// & Gallery subfolder for a sample: its ZIP name without ".zip" (e.g. "1984-03-05_WLWT_NBC_NBC-Teletext")
function galleryFolderName(submission) {
    return submission.zip_name.replace(/\.zip$/i, "");
}

/*
* & Copy the next batch of gallery images to "gallery-images/<NAT ID>/<ZIP name>/<path inside the ZIP>".
* Returns true once every image has been copied.
*/
async function copyGalleryImageBatch(env, submission, natId) {
    const batchSize = Number(env.IMAGE_BATCH_SIZE) || 15;
    const prefix = `submissions/${submission.id}/images/`;
    const zipFolder = galleryFolderName(submission);

    // Pick up after the last image copied in the previous run
    const listing = await env.INCOMING.list({
        prefix,
        limit: batchSize,
        ...(submission.images_cursor ? { startAfter: submission.images_cursor } : {})
    });

    for (const object of listing.objects) {
        const relativePath = object.key.slice(prefix.length);
        const contentType = IMAGE_EXTENSIONS[getExtension(relativePath)] ?? "application/octet-stream";

        await copyObject(env.INCOMING, object.key, env.GALLERY,
            `${GALLERY_IMAGE_PREFIX}${natId}/${zipFolder}/${relativePath}`, { contentType });
    }

    // Progress is saved once per batch. If a run is cut off, that batch is simply copied again
    const lastObject = listing.objects.at(-1);
    if (lastObject) await updateSubmission(env, submission.id, { images_cursor: lastObject.key });

    return !listing.truncated;
}

// & Create a NAT ID ("NAT_" + 7 random digits, never starting with 0) that isn't used anywhere (see isNatIdFree)
async function createNatId(env, tables) {
    for (let attempt = 0; attempt < 10; attempt++) {
        const number = crypto.getRandomValues(new Uint32Array(1))[0] % 9000000 + 1000000;
        const natId = `NAT_${number}`;
        if (await isNatIdFree(env, tables, natId)) return natId;
    }

    throw new Error("Could not find a free NAT ID");
}

// & Whether a NAT ID is unused: not in sample_ids, any dataset's IA_ID, this queue (including a rename in progress), or on IA
async function isNatIdFree(env, tables, natId) {
    const tablesWithIaId = Object.values(tables)
        .filter(config => config.columns.includes("IA_ID"))
        .map(config => config.table);

    // Check the database first
    const checks = [
        env.DB.prepare(`SELECT 1 FROM sample_ids WHERE NAT_ID = ? COLLATE NOCASE LIMIT 1`).bind(natId),
        env.DB.prepare(`SELECT 1 FROM sample_submissions WHERE nat_id = ? OR rename_to = ? LIMIT 1`).bind(natId, natId),
        ...tablesWithIaId.map(table =>
            env.DB.prepare(`SELECT 1 FROM ${table} WHERE IA_ID = ? COLLATE NOCASE LIMIT 1`).bind(natId))
    ];

    const results = await env.DB.batch(checks);
    if (results.some(result => result.results?.length)) return false;

    // Then IA, so the ID is still free if the sample is uploaded there later ("{}" means the identifier was never used)
    const response = await fetch(`https://archive.org/metadata/${natId}`);
    const data = await response.json().catch(() => null);
    return response.ok && data !== null && Object.keys(data).length === 0;
}


/* ADMIN ROUTES */

// & Admin routes (the caller has already checked the admin key)
async function handleAdminRoutes(request, env, tables, url, options) {
    const path = url.pathname;
    const method = request.method;

    // GET /api/admin/sample-submissions?status=held
    if (path === "/api/admin/sample-submissions" && method === "GET") {
        return await listSubmissions(env, url.searchParams.get("status"));
    }

    const match = path.match(/^\/api\/admin\/sample-submissions\/([0-9a-f-]{36})(\/.*)?$/);
    if (!match) return jsonResponse({ error: "Not found" }, 404);

    const [, id, rest = ""] = match;
    const submission = await getSubmission(env, id);
    if (!submission) return jsonResponse({ error: "Not found" }, 404);

    const fileSlot = rest.match(/^\/files\/(raw|zip|pages)$/)?.[1];
    const [, partsSlot, partsAction = ""] = rest.match(/^\/files\/(raw|zip|pages)\/parts(\/complete)?$/) ?? [];

    if (rest === "" && method === "GET") return jsonResponse(toAdminView(submission));
    if (fileSlot && method === "GET") return await downloadFile(env, submission, fileSlot);
    if (fileSlot && method === "PUT") return await replaceFile(request, env, tables, submission, fileSlot);
    if (partsSlot) return await replaceFileInParts(request, env, tables, url, submission, partsSlot, partsAction);
    if (rest === "/images" && method === "PUT") return await replaceImage(request, env, submission, options);
    if (rest === "/approve" && method === "POST") return await approveSubmission(request, env, tables, submission);
    if (rest === "/retry" && method === "POST") return await retrySubmission(env, submission);
    if (rest === "/reject" && method === "POST") return await rejectSubmission(request, env, submission);
    if (rest === "/rename-nat-id" && method === "POST") return await startRename(request, env, tables, submission);

    return jsonResponse({ error: "Not found" }, 404);
}

// & List the 200 newest submissions, optionally only one status
async function listSubmissions(env, status) {
    const statement = status
        ? env.DB.prepare(`SELECT * FROM sample_submissions WHERE status = ? ORDER BY created_at DESC LIMIT 200`).bind(status)
        : env.DB.prepare(`SELECT * FROM sample_submissions ORDER BY created_at DESC LIMIT 200`);

    const { results } = await statement.all();
    return jsonResponse(results.map(toAdminView));
}

// & Download a submission's raw file, ZIP, or WST JSON
async function downloadFile(env, submission, slot) {
    const object = await env.INCOMING.get(submission[`${slot}_key`] || "");
    if (!object) return jsonResponse({ error: "File not found" }, 404);

    const headers = {
        "Content-Type": object.httpMetadata?.contentType || "application/octet-stream",
        "Content-Disposition": `attachment; filename="${submission[`${slot}_name`]}"`
    };

    // A compressed WST JSON is sent as it's stored; browsers save it uncompressed (with curl, add --compressed)
    if (object.httpMetadata?.contentEncoding === "gzip") {
        return new Response(object.body, { headers: { ...headers, "Content-Encoding": "gzip" }, encodeBody: "manual" });
    }

    return new Response(object.body, { headers });
}

// & Replace a raw file, ZIP, or WST JSON with a cleaned version (one request, up to 95 MB)
async function replaceFile(request, env, tables, submission, slot) {
    if (!canEdit(submission)) {
        return jsonResponse({ error: `Can't replace files while ${submission.status}` }, 409);
    }

    const response = await saveFile(request, env, tables, submission, slot);
    if (!response.ok) return response;

    return await afterFileReplaced(env, tables, submission, slot, response);
}

// & Replace a file sent in parts (over 95 MB). Same steps as the uploader's /parts routes
async function replaceFileInParts(request, env, tables, url, submission, slot, action) {
    if (!canEdit(submission)) {
        return jsonResponse({ error: `Can't replace files while ${submission.status}` }, 409);
    }

    const response = await handleFileParts(request, env, tables, url, submission, slot, action);
    if (!response.ok || action !== "/complete") return response;

    return await afterFileReplaced(env, tables, submission, slot, response);
}

// & After a file is replaced: check the files again, and copy the new one when the submission publishes
async function afterFileReplaced(env, tables, submission, slot, response) {
    // A JSON uploaded during review is the final pages JSON. It replaces a contributor's session JSON, which isn't kept
    if (slot === "pages" && submission.session_json) await updateSubmission(env, submission.id, { session_json: 0 });

    const updated = await getSubmission(env, submission.id);
    if (updated.zip_key) {
        const check = await checkFiles(env, updated, getSubmissionDataset(tables, updated.dataset));
        if (!check.ok) return jsonResponse({ error: check.error }, 400);

        await updateSubmission(env, submission.id, { zip_entries: JSON.stringify(check.entries) });
    }

    const stepToRedo = { raw: "teletext_copied", zip: "zips_copied", pages: "teletext_copied" }[slot];
    await updateSubmission(env, submission.id, { [stepToRedo]: 0 });


    return response;
}

// & Add or replace one gallery image
async function replaceImage(request, env, submission, options) {
    if (!canEdit(submission)) {
        return jsonResponse({ error: `Can't replace images while ${submission.status}` }, 409);
    }

    const response = await saveImage(request, env, submission, options);

    // Copy every image and build the manifest again when the submission publishes
    if (response.ok) {
        await updateSubmission(env, submission.id, { images_cursor: null, images_copied: 0, gallery_built: 0 });
    }

    return response;
}

// & Approve a held (or failed) submission, optionally setting extra columns such as "Cleaned"
async function approveSubmission(request, env, tables, submission) {
    if (!["held", "failed"].includes(submission.status)) {
        return jsonResponse({ error: `Can't approve while ${submission.status}` }, 409);
    }

    const body = await request.json().catch(() => ({}));
    const dataset = getSubmissionDataset(tables, submission.dataset);
    const { config } = dataset;

    // A T34-only sample needs the final pages JSON you made from it (the viewer reads it)
    if (submission.t34_only && !submission.pages_key) {
        return jsonResponse({ error: "Upload the final pages JSON first (PUT /files/pages)" }, 400);
    }

    // A session JSON can't be published: the viewer only opens the final pages JSON
    if (submission.session_json) {
        return jsonResponse({ error: "This is still the contributor's session JSON. Upload the final pages JSON first (PUT /files/pages)" }, 400);
    }

    // Every sample needs its ZIP before it can publish (T34-only samples come without one)
    const check = await checkFiles(env, submission, dataset);
    if (!check.ok) return jsonResponse({ error: check.error }, 400);
    await updateSubmission(env, submission.id, { zip_entries: JSON.stringify(check.entries) });

    // Only columns the table has (never the ID column)
    const overrides = {};
    for (const [column, value] of Object.entries(body.columns || {})) {
        if (!config.columns.includes(column) || column === config.idField) {
            return jsonResponse({ error: `Unknown column for ${config.table}: ${column}` }, 400);
        }
        overrides[column] = value;
    }

    await updateSubmission(env, submission.id, {
        status: "queued",
        attempts: 0,
        error: null,
        row_overrides: Object.keys(overrides).length ? JSON.stringify(overrides) : submission.row_overrides
    });

    return jsonResponse({ status: "queued" });
}

// & Re-queue a failed submission
async function retrySubmission(env, submission) {
    if (submission.status !== "failed") {
        return jsonResponse({ error: "Only failed submissions can be retried" }, 409);
    }

    await updateSubmission(env, submission.id, { status: "queued", attempts: 0, error: null });
    return jsonResponse({ status: "queued" });
}

// & Reject a submission and delete its uploaded files
async function rejectSubmission(request, env, submission) {
    if (submission.status === "published") {
        return jsonResponse({ error: "Already published" }, 409);
    }

    const body = await request.json().catch(() => ({}));

    await deleteFolder(env.INCOMING, `submissions/${submission.id}/`);
    await updateSubmission(env, submission.id, { status: "rejected", admin_note: cleanString(body.note, 2000) });

    return jsonResponse({ status: "rejected" });
}

// & Files can only be replaced before the submission is queued or published
function canEdit(submission) {
    return ["held", "failed", "uploading"].includes(submission.status);
}

// & Submission as the admin routes return it: JSON columns parsed, upload token hash left out
function toAdminView(submission) {
    const { upload_token_hash, ...view } = submission;

    return {
        ...view,
        metadata: JSON.parse(submission.metadata || "{}"),
        row_overrides: JSON.parse(submission.row_overrides || "{}"),
        zip_entries: JSON.parse(submission.zip_entries || "[]")
    };
}

// & Check the admin key (the same ADMIN_KEY your gallery routes use) from "?key=" or "Authorization: Bearer"
async function hasAdminKey(request, env, url) {
    if (!env.ADMIN_KEY) return false;

    const authorization = request.headers.get("Authorization") || "";
    const givenKey = authorization.startsWith("Bearer ")
        ? authorization.slice("Bearer ".length)
        : (url.searchParams.get("key") || "");

    // Compare hashes in constant time, so the response time doesn't reveal how much of the key was right
    const [givenHash, realHash] = await Promise.all([sha256Bytes(givenKey), sha256Bytes(env.ADMIN_KEY)]);
    return crypto.subtle.timingSafeEqual(givenHash, realHash);
}


/* DATABASE AND R2 HELPERS */

// & Get one submission by ID, or null
async function getSubmission(env, id) {
    return await env.DB.prepare(`SELECT * FROM sample_submissions WHERE id = ?`).bind(id).first();
}

/*
* & Update columns on a submission and set "updated_at"
* ! Column names come from this file only, never from a request
*/
async function updateSubmission(env, id, fields) {
    const columns = Object.keys(fields);
    const assignments = columns.map(column => `${column} = ?`).join(", ");

    await env.DB.prepare(`
        UPDATE sample_submissions
        SET ${assignments}, updated_at = datetime('now')
        WHERE id = ?
    `).bind(...columns.map(column => fields[column]), id).run();
}

// & Load a submission, checking the "X-Upload-Token" header the uploader was given
async function loadWithUploadToken(request, env, id) {
    const submission = await getSubmission(env, id);
    if (!submission) return jsonResponse({ error: "Not found" }, 404);

    const givenHash = await sha256Bytes(request.headers.get("X-Upload-Token") || "");
    const storedHash = hexToBytes(submission.upload_token_hash);

    if (!crypto.subtle.timingSafeEqual(givenHash, storedHash)) {
        return jsonResponse({ error: "Unauthorized" }, 401);
    }

    return submission;
}

// & Copy one object between R2 buckets
async function copyObject(fromBucket, fromKey, toBucket, toKey, httpMetadata) {
    const object = await fromBucket.get(fromKey);
    if (!object) throw new Error(`Missing R2 object ${fromKey}`);

    // A gzip-compressed WST JSON stays compressed (and marked that way) in its new bucket
    const contentEncoding = object.httpMetadata?.contentEncoding;
    await toBucket.put(toKey, object.body, { httpMetadata: { ...httpMetadata, ...(contentEncoding ? { contentEncoding } : {}) } });
}

// & Delete every object under a prefix
async function deleteFolder(bucket, prefix) {
    let cursor;

    do {
        const listing = await bucket.list({ prefix, cursor, limit: 1000 });
        if (listing.objects.length) await bucket.delete(listing.objects.map(object => object.key));

        cursor = listing.truncated ? listing.cursor : undefined;
    } while (cursor);
}


// & The first characters of a JSON file in R2, decompressing it if it was stored gzip-compressed.
// Only the start is read: a WST JSON (especially a session) can be hundreds of MB
async function readJsonStart(bucket, key) {
    const head = await bucket.head(key);
    if (!head) return "";

    if (head.httpMetadata?.contentEncoding !== "gzip") {
        const start = await bucket.get(key, { range: { offset: 0, length: 64 } });
        return await start.text();
    }

    const start = await bucket.get(key, { range: { offset: 0, length: Math.min(head.size, 64 * 1024) } });
    const bytes = new Uint8Array(await start.arrayBuffer());
    if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return "";

    // Decompress just the first chunk. The rest of the file isn't here, so the stream would end with an error; that's expected
    const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip")).getReader();
    try {
        const { value } = await reader.read();
        return value ? new TextDecoder().decode(value).slice(0, 64) : "";
    } catch {
        return "";
    } finally {
        reader.cancel().catch(() => { });
    }
}


/* ZIP READER */

// & List the file names in a ZIP stored in R2. Only the end of the file (the ZIP's directory) is downloaded
export async function listZipEntries(bucket, key, size) {

    // The directory's locator is in the last 22 bytes, after a comment of up to 65,535 bytes
    const tailLength = Math.min(size, 65557);
    const tailObject = await bucket.get(key, { range: { suffix: tailLength } });
    const tail = new Uint8Array(await tailObject.arrayBuffer());

    return parseZipDirectory(tail, size, async (offset, length) => {
        const object = await bucket.get(key, { range: { offset, length } });
        return new Uint8Array(await object.arrayBuffer());
    });
}

// & Read the file names out of a ZIP's central directory
export async function parseZipDirectory(tail, size, readRange) {
    const view = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);

    // Find the "end of central directory" record, searching backward
    let endRecord = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
        if (view.getUint32(i, true) === 0x06054b50) {
            endRecord = i;
            break;
        }
    }
    if (endRecord < 0) throw new Error("not a ZIP file");

    const entryCount = view.getUint16(endRecord + 10, true);
    const directorySize = view.getUint32(endRecord + 12, true);
    const directoryOffset = view.getUint32(endRecord + 16, true);

    if (entryCount === 0xffff || directoryOffset === 0xffffffff) throw new Error("ZIP64 archives are not supported");
    if (directoryOffset + directorySize > size) throw new Error("corrupt central directory");
    if (directorySize > 4 * 1024 * 1024) throw new Error("central directory too large");

    // Use the tail if the directory is already in it; otherwise download just the directory
    const tailStart = size - tail.length;
    const directory = directoryOffset >= tailStart
        ? tail.subarray(directoryOffset - tailStart, directoryOffset - tailStart + directorySize)
        : await readRange(directoryOffset, directorySize);

    const directoryView = new DataView(directory.buffer, directory.byteOffset, directory.byteLength);
    const decoder = new TextDecoder();
    const names = [];
    let position = 0;

    for (let entry = 0; entry < entryCount; entry++) {
        const isValidEntry = position + 46 <= directory.length
            && directoryView.getUint32(position, true) === 0x02014b50;
        if (!isValidEntry) throw new Error("corrupt central directory");

        const nameLength = directoryView.getUint16(position + 28, true);
        const extraLength = directoryView.getUint16(position + 30, true);
        const commentLength = directoryView.getUint16(position + 32, true);
        const name = decoder.decode(directory.subarray(position + 46, position + 46 + nameLength));

        // Skip folder entries
        if (!name.endsWith("/")) names.push(name);

        position += 46 + nameLength + extraLength + commentLength;
    }

    return names;
}


/* VALIDATION */

// & Check the form fields against FORM_FIELDS
function validateFields(config, input) {
    const values = {};
    const errors = [];

    for (const [name, rule] of Object.entries(FORM_FIELDS)) {

        // Skip fields this table doesn't have, unless they're needed for the file name
        if (!rule.forName && !config.columns.includes(name)) continue;

        const label = name.replace(/_/g, " ");
        const value = cleanString(input[name], rule.max || 500);

        if (!value) {
            if (rule.required) errors.push(`${label} is required`);
            continue;
        }
        if (rule.pattern && !rule.pattern.test(value)) {
            errors.push(`${label} has an invalid format`);
            continue;
        }

        values[name] = value;
    }

    // Several programs are kept as "Title A | Title B" (the form joins them; this tidies the spacing and drops empty ones)
    if (values.Program_Title) {
        values.Program_Title = values.Program_Title.split("|").map(title => title.trim()).filter(Boolean).join(" | ") || null;
        if (!values.Program_Title) delete values.Program_Title;
    }

    if (values.Date && Number.isNaN(new Date(`${values.Date}T00:00:00Z`).getTime())) {
        errors.push("Date is not a real date");
    }

    const needsAffiliate = values.Network && AFFILIATE_NETWORKS.includes(values.Network.toUpperCase());
    if (needsAffiliate && !values.Affiliate) {
        errors.push(`Affiliate is required for ${values.Network} samples`);
    }

    return { values, errors };
}

// & Clean up an image's path inside the ZIP (e.g. "images/Page-100-1.png"). Returns null for "..", absolute paths, or odd characters
function safeRelativePath(path) {
    const parts = String(path).replace(/\\/g, "/").split("/").filter(Boolean);
    if (!parts.length || parts.length > 6) return null;

    for (const part of parts) {
        const isSafe = part !== "." && part !== ".." && /^[A-Za-z0-9._ ()-]{1,150}$/.test(part);
        if (!isSafe) return null;
    }

    return parts.join("/");
}

// & Check a Cloudflare Turnstile token
async function verifyTurnstile(env, token, ip) {
    const secret = env.TURNSTILE_SECRET_KEY ?? env.TURNSTILE_SECRET;
    if (!secret) console.warn("Turnstile: no TURNSTILE_SECRET_KEY secret on this Worker");
    if (!token) console.warn("Turnstile: the form sent no token");
    if (!secret || !token) return false;

    const form = new FormData();
    form.append("secret", secret);
    form.append("response", token);
    if (ip) form.append("remoteip", ip);

    const response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: form });
    const result = await response.json().catch(() => ({}));

    // Shows up in "npx wrangler tail": e.g. invalid-input-secret (wrong or test secret), invalid-input-response
    // (site key and secret don't match, or a bad token), timeout-or-duplicate (token expired or already used)
    if (result.success !== true) console.warn("Turnstile failed:", JSON.stringify(result["error-codes"] ?? result));
    return result.success === true;
}


// & Check a batch token from /api/submissions/session. Returns its batch ID, or null if it's invalid or expired
async function readBatchToken(env, token) {
    const parts = String(token ?? "").split(".");
    if (parts.length !== 3) return null;

    const [batchId, expires, signature] = parts;
    if (!(Number(expires) > Date.now())) return null;

    const expected = await hmacHex(env, `${batchId}.${expires}`);
    const [given, real] = await Promise.all([sha256Bytes(signature), sha256Bytes(expected)]);
    return crypto.subtle.timingSafeEqual(given, real) ? batchId : null;
}

// & HMAC-SHA256 signature (hex) used for batch tokens.
// Signed with SUBMISSION_SIGNING_KEY, or the Turnstile secret if that isn't set
async function hmacHex(env, text) {
    const secret = env.SUBMISSION_SIGNING_KEY ?? env.TURNSTILE_SECRET_KEY ?? env.TURNSTILE_SECRET;
    if (!secret) throw new Error("No signing key: set SUBMISSION_SIGNING_KEY or TURNSTILE_SECRET_KEY");

    const key = await crypto.subtle.importKey(
        "raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
    );
    const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text)));
    return [...signature].map(byte => byte.toString(16).padStart(2, "0")).join("");
}


/* SMALL HELPERS */

/*
* & Let Joshua know something happened. Sends an email and/or a Discord message, whichever is set up:
*   Email:   the "EMAIL" send_email binding + NOTIFY_EMAIL_TO and NOTIFY_EMAIL_FROM in wrangler.jsonc
*   Discord: the DISCORD_WEBHOOK_URL secret
* A failed notification never stops a submission
*/
async function notify(env, subject, body = subject, { discord = true } = {}) {
    if (env.EMAIL && env.NOTIFY_EMAIL_TO) {
        try {
            await env.EMAIL.send({
                to: env.NOTIFY_EMAIL_TO,
                from: env.NOTIFY_EMAIL_FROM || "submissions@nateletext.com",
                subject: `[nateletext] ${subject}`.slice(0, 200),
                text: body
            });
        } catch (error) {
            console.error("Email notification failed:", error);
        }
    }

    if (env.DISCORD_WEBHOOK_URL && discord) {
        try {
            await fetch(env.DISCORD_WEBHOOK_URL, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    content: `**${subject}**\n${body}`.slice(0, 1900),
                    // Never ping anyone, even if a contributor typed @everyone in a field
                    allowed_mentions: { parse: [] }
                })
            });
        } catch (error) {
            console.error("Discord notification failed:", error);
        }
    }
}

// & "1983-01-15" -> "Jan 15, 1983"
function formatShortDate(date) {
    const [year, month, day] = date.split("-");
    return `${MONTH_NAMES[Number(month) - 1].slice(0, 3)} ${day.padStart(2, "0")}, ${year}`;
}

// & The public summary in the "Now Available" announcement (no email, notes, or submission ID)
function publicSummaryLines(serviceName, submission, metadata, natId) {
    return [
        `Service: ${serviceName}`,
        `Date: ${metadata.Date}`,
        `Program: ${metadata.Program_Title || "(none)"}`,
        `Tape: ${[metadata.Tape_Type, metadata.Tape_Speed].filter(Boolean).join(" ") || "(none)"}`,
        `Recovered by: ${submission.contributor_name}`,
        `Gallery images: ${submission.images_count}`,
        natId ? `NAT ID: ${natId}` : null
    ].filter(line => line !== null);
}

/*
* & Public announcement in the site's Discord updates channel when a sample goes live (DISCORD_PUBLIC_WEBHOOK_URL).
* Only public details: service, station, date, program, tape, the "Recovered By" credit, and the thumbnail.
* Never the contributor's email, notes, or review links (those only go to the private notify() channel)
*/
async function announcePublished(env, tables, submission, natId) {
    if (!env.DISCORD_PUBLIC_WEBHOOK_URL) return;

    try {
        const dataset = getSubmissionDataset(tables, submission.dataset);
        const metadata = JSON.parse(submission.metadata);
        const serviceName = getServiceName(metadata, dataset.config);

        // Link to the sample's image gallery (PUBLIC_SAMPLE_URL in wrangler.jsonc). Left out for samples with no gallery images
        const link = env.PUBLIC_SAMPLE_URL && submission.images_count > 0
            ? env.PUBLIC_SAMPLE_URL.replaceAll("{dataset}", encodeURIComponent(dataset.key)).replaceAll("{id}", encodeURIComponent(natId))
            : null;

        const thumbnail = await getThumbnailUrl(env, submission, natId);

        // "Keyfax (Jan 15, 1983)"
        const heading = `${serviceName} (${formatShortDate(metadata.Date)})`;

        // The details go in the message text; the card only carries the linked title and the thumbnail
        // The first line is bold (Discord markdown) with a blank line under it. Markdown characters in the name are escaped
        const boldHeading = `**Now Available: ${heading.replace(/[\\*_~`|]/g, "\\$&")}**`;
        const content = [boldHeading, "", ...publicSummaryLines(serviceName, submission, metadata, natId)].join("\n");

        const embed = {
            title: heading.slice(0, 250),
            color: 0x152de3,
            ...(link ? { url: link } : {}),
            ...(thumbnail ? { image: { url: thumbnail } } : {})
        };

        const response = await fetch(env.DISCORD_PUBLIC_WEBHOOK_URL, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ content: content.slice(0, 1900), embeds: [embed], allowed_mentions: { parse: [] } })
        });

        if (!response.ok) console.error(`Public announcement failed: HTTP ${response.status} ${await response.text()}`);
    } catch (error) {
        // An announcement that fails never affects the published sample
        console.error("Public announcement failed:", error);
    }
}

// & The site's main address for links (Download_Link, Thumbnail).
// SITE_ORIGIN can list several origins for auth.js ("https://nateletext.com,https://www.nateletext.com"); the first one is used
function getSiteOrigin(env) {
    const first = String(env.SITE_ORIGIN ?? "").split(",")[0].trim().replace(/\/+$/, "");
    return first || "https://nateletext.com";
}

// & True when the private and public webhooks post to the same channel (the dev site's test channel), so each event
// is posted once. Set DISCORD_ONE_CHANNEL = "true" in wrangler.jsonc, or use the same webhook URL for both secrets
function sharesOneChannel(env) {
    if (!env.DISCORD_WEBHOOK_URL) return false;
    return env.DISCORD_ONE_CHANNEL === "true" || env.DISCORD_WEBHOOK_URL === env.DISCORD_PUBLIC_WEBHOOK_URL;
}

// & "2026-11-19 12:05:00" in Eastern Time, matching "Date_Added"
function easternTimestamp(date = new Date()) {
    const formatter = new Intl.DateTimeFormat("en-CA", {
        timeZone: "America/New_York",
        year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", second: "2-digit",
        hourCycle: "h23"
    });

    const parts = Object.fromEntries(formatter.formatToParts(date).map(part => [part.type, part.value]));
    return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`;
}

// & Upload size limit per file in MB (MAX_UPLOAD_MB in wrangler.jsonc, default 500). Files over 95 MB are sent in parts
function getMaxUploadMB(env) {
    return Number(env.MAX_UPLOAD_MB) || 500;
}

// & Lowercase extension with the dot (e.g. ".zip"), or "" if there isn't one
function getExtension(fileName) {
    return fileName.includes(".") ? fileName.slice(fileName.lastIndexOf(".")).toLowerCase() : "";
}

// & Trim a string, remove control characters, and cut it to a maximum length. Returns null if empty
function cleanString(value, maxLength) {
    if (typeof value !== "string") return null;

    const cleaned = value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "").trim();
    return cleaned ? cleaned.slice(0, maxLength) : null;
}

// & Random hex string (used for upload tokens)
function randomHex(byteCount) {
    const bytes = crypto.getRandomValues(new Uint8Array(byteCount));
    return [...bytes].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

// & SHA-256 hash as bytes
async function sha256Bytes(text) {
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return new Uint8Array(hash);
}

// & SHA-256 hash as a hex string
async function sha256Hex(text) {
    const bytes = await sha256Bytes(text);
    return [...bytes].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

// & Hex string -> bytes
function hexToBytes(hex) {
    const bytes = new Uint8Array(hex.length / 2);
    for (let i = 0; i < bytes.length; i++) {
        bytes[i] = parseInt(hex.substr(i * 2, 2), 16);
    }
    return bytes;
}

// & JSON response with a status code
function jsonResponse(data, status = 200) {
    return new Response(JSON.stringify(data), {
        status,
        headers: { "Content-Type": "application/json; charset=utf-8" }
    });
}