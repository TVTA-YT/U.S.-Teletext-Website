// Magic link login routes (/api/auth/*)
import { handleAuth, handleAdmin, getSessionUser } from "../../js/auth.js";

// Teletext News routes (/api/news, /api/admin/news*)
import { handleNews } from "./news.js";

// Submission form proxy (/api/submit). This will check Cloudflare Turnstile and file types, then forward to Formspree
import { handleSubmit } from "../../js/submit.js";

// Automated sample submissions (/api/submissions*, /api/admin/sample-submissions*) and the cron job that publishes them
import { handleSubmissions, processSubmissionQueue } from "./submissions.js";

// ^ Show new records for 7 days
const NEW_WINDOW_DAYS = 7;
const NEW_WINDOW_SECONDS = NEW_WINDOW_DAYS * 24 * 60 * 60;

// Dataset configurations
const tables = {
    abcPlus: {
        table: "ABC_PLUS",
        idField: "ID",
        type: "nonTeletext",
        dateField: "Date",
        sampleCondition: `TEXT1 IS NOT NULL AND TRIM(CAST(TEXT1 AS TEXT)) != ''`,
        columns: ["ID", "Year", "Month", "Date", "Affiliate", "Program_Title", "Tape_Type", "Tape_Speed", "TEXT1", "TEXT2", "Network", "Service_Name", "Notes", "Recovered_By", "Date_Added"]
    },
    acquire: {
        table: "Acquire",
        idField: "ID",
        type: "teletext",
        dateField: "Date",
        sampleCondition: `Download_Link IS NOT NULL AND TRIM(CAST(Download_Link AS TEXT)) != ''`,
        columns: ["ID", "Year", "Month", "Date", "Program_Title", "Tape_Type", "Tape_Speed", "Download_Link", "Thumbnail", "Network", "Service_Name", "Notes", "Date_Added", "Recovered_By", "IA_ID", "Teletext_Sample", "Cleaned"]
    },
    datavizion: {
        table: "DaTaVizion",
        idField: "ID",
        type: "teletext",
        dateField: "Date",
        sampleCondition: `Download_Link IS NOT NULL AND TRIM(CAST(Download_Link AS TEXT)) != ''`,
        columns: ["ID", "Year", "Month", "Date", "Program_Title", "Tape_Type", "Tape_Speed", "Download_Link", "Thumbnail", "Network", "Service_Name", "Notes", "Date_Added", "Recovered_By", "IA_ID", "Teletext_Sample", "Cleaned"]
    },
    edutel: {
        table: "Edutel",
        idField: "ID",
        type: "teletext",
        dateField: "Date",
        sampleCondition: `(Download_Link IS NOT NULL AND TRIM(CAST(Download_Link AS TEXT)) != '') OR (NABTS_Stream IS NOT NULL AND TRIM(CAST(NABTS_Stream AS TEXT)) != '')`,
        isNabts: true,
        columns: ["ID", "Year", "Month", "Date", "Program_Title", "Tape_Type", "Tape_Speed", "Download_Link", "Thumbnail", "Network", "Service_Name", "Notes", "Date_Added", "Recovered_By", "IA_ID", "NABTS_Stream"]
    },
    electra: {
        table: "Electra",
        idField: "ID",
        type: "teletext",
        dateField: "Date",
        sampleCondition: `Download_Link IS NOT NULL AND TRIM(CAST(Download_Link AS TEXT)) != ''`,
        columns: ["ID", "Year", "Month", "Date", "Program_Title", "Tape_Type", "Tape_Speed", "Download_Link", "Thumbnail", "Network", "Service_Name", "Notes", "Date_Added", "Recovered_By", "IA_ID", "Teletext_Sample", "Cleaned"]
    },
    extravision: {
        table: "ExtraVision",
        idField: "ID",
        type: "teletext",
        dateField: "Date",
        sampleCondition: `(Download_Link IS NOT NULL AND TRIM(CAST(Download_Link AS TEXT)) != '') OR (NABTS_Stream IS NOT NULL AND TRIM(CAST(NABTS_Stream AS TEXT)) != '')`,
        isNabts: true,
        columns: ["ID", "Year", "Month", "Date", "Affiliate", "Program_Title", "Tape_Type", "Tape_Speed", "Download_Link", "Thumbnail", "Network", "Service_Name", "Notes", "Date_Added", "Recovered_By", "IA_ID", "NABTS_Stream"]
    },
    gemstar: {
        table: "Gemstar",
        idField: "ID",
        type: "epg",
        epgFolder: "gemstar",
        dateField: "Record_Date",
        sampleCondition: `Data IS NOT NULL AND TRIM(CAST(Data AS TEXT)) != ''`,
        columns: ["ID", "Year", "Month", "Record_Date", "Program_Title", "Tape_Type", "Tape_Speed", "Data", "Network", "Affiliate", "Service_Name", "Notes", "Date_Added", "Recovered_By", "Dataset_Name"]
    },
    iptvAgids: {
        table: "IPTV_AGIDS",
        idField: "ID",
        type: "nonTeletext",
        dateField: "Date",
        sampleCondition: `TEXT1 IS NOT NULL AND TRIM(CAST(TEXT1 AS TEXT)) != ''`,
        columns: ["ID", "Year", "Month", "Date", "Program_Title", "Tape_Type", "Tape_Speed", "TEXT1", "TEXT2", "Network", "Service_Name", "Notes", "Recovered_By", "Date_Added"]
    },
    kcet: {
        table: "KCET",
        idField: "ID",
        type: "nonTeletext",
        dateField: "Date",
        sampleCondition: `HTML_Link IS NOT NULL AND TRIM(CAST(HTML_Link AS TEXT)) != ''`,
        columns: ["ID", "Year", "Month", "Date", "Program_Title", "Tape_Type", "Tape_Speed", "HTML_Link", "Network", "Service_Name", "Notes", "Recovered_By", "Date_Added"]
    },
    ketAgtext: {
        table: "KET_AgText",
        idField: "ID",
        type: "nonTeletext",
        dateField: "Date",
        sampleCondition: `HTML_Link IS NOT NULL AND TRIM(CAST(HTML_Link AS TEXT)) != ''`,
        columns: ["ID", "Year", "Month", "Date", "Program_Title", "Tape_Type", "Tape_Speed", "HTML_Link", "Network", "Service_Name", "Notes", "Recovered_By", "Date_Added"]
    },
    keyfax: {
        table: "Keyfax",
        idField: "ID",
        type: "teletext",
        dateField: "Date",
        sampleCondition: `Download_Link IS NOT NULL AND TRIM(CAST(Download_Link AS TEXT)) != ''`,
        columns: ["ID", "Year", "Month", "Date", "Program_Title", "Tape_Type", "Tape_Speed", "Download_Link", "Thumbnail", "Network", "Service_Name", "Notes", "Date_Added", "Recovered_By", "IA_ID", "Teletext_Sample", "Cleaned"]
    },
    nbcTeletext: {
        table: "NBC_Teletext",
        idField: "ID",
        type: "teletext",
        dateField: "Date",
        sampleCondition: `(Download_Link IS NOT NULL AND TRIM(CAST(Download_Link AS TEXT)) != '') OR (NABTS_Stream IS NOT NULL AND TRIM(CAST(NABTS_Stream AS TEXT)) != '')`,
        isNabts: true,
        r2Folder: "nbcteletext",
        columns: ["ID", "Year", "Month", "Date", "Affiliate", "Program_Title", "Tape_Type", "Tape_Speed", "Download_Link", "Thumbnail", "Network", "Service_Name", "Notes", "Date_Added", "Recovered_By", "IA_ID", "NABTS_Stream"]
    },
    penntext: {
        table: "PENNTEXT",
        idField: "ID",
        type: "nonTeletext",
        dateField: "Date",
        sampleCondition: `TEXT1 IS NOT NULL AND TRIM(CAST(TEXT1 AS TEXT)) != ''`,
        columns: ["ID", "Year", "Month", "Date", "Program_Title", "Tape_Type", "Tape_Speed", "TEXT1", "TEXT2", "Network", "Service_Name", "Notes", "Recovered_By", "Date_Added"]
    },
    sssCabletext: {
        table: "SSS_Cabletext",
        idField: "ID",
        type: "teletext",
        dateField: "Date",
        sampleCondition: `Download_Link IS NOT NULL AND TRIM(CAST(Download_Link AS TEXT)) != ''`,
        columns: ["ID", "Year", "Month", "Date", "Program_Title", "Tape_Type", "Tape_Speed", "Download_Link", "Thumbnail", "Network", "Service_Name", "Notes", "Date_Added", "Recovered_By", "IA_ID", "Teletext_Sample", "Cleaned"]
    },
    sssTeletext: {
        table: "SSS_Teletext",
        idField: "ID",
        type: "teletext",
        dateField: "Date",
        sampleCondition: `Download_Link IS NOT NULL AND TRIM(CAST(Download_Link AS TEXT)) != ''`,
        columns: ["ID", "Year", "Month", "Date", "Program_Title", "Tape_Type", "Tape_Speed", "Download_Link", "Thumbnail", "Network", "Service_Name", "Notes", "Date_Added", "Recovered_By", "IA_ID", "Teletext_Sample", "Cleaned"]
    },
    starsight: {
        table: "StarSight",
        idField: "ID",
        type: "epg",
        epgFolder: "starsight",
        dateField: "Record_Date",
        sampleCondition: `Data IS NOT NULL AND TRIM(CAST(Data AS TEXT)) != ''`,
        columns: ["ID", "Year", "Month", "Record_Date", "Program_Title", "Tape_Type", "Tape_Speed", "Data", "Network", "Affiliate", "Service_Name", "Notes", "Date_Added", "Recovered_By", "Dataset_Name"]
    },
    virtext: {
        table: "Virtext",
        idField: "ID",
        type: "teletext",
        dateField: "Date",
        sampleCondition: `Download_Link IS NOT NULL AND TRIM(CAST(Download_Link AS TEXT)) != ''`,
        columns: ["ID", "Year", "Month", "Date", "Program_Title", "Tape_Type", "Tape_Speed", "Download_Link", "Thumbnail", "Network", "Service_Name", "Notes", "Date_Added", "Recovered_By", "IA_ID", "Teletext_Sample", "Cleaned"]
    },
    wisconsinInfotextText: {
        table: "Wis_Infotext",
        idField: "ID",
        type: "nonTeletext",
        dateField: "Date",
        sampleCondition: `TEXT1 IS NOT NULL AND TRIM(CAST(TEXT1 AS TEXT)) != ''`,
        columns: ["ID", "Year", "Month", "Date", "Program_Title", "Tape_Type", "Tape_Speed", "TEXT1", "TEXT2", "Network", "Service_Name", "Notes", "Recovered_By", "Date_Added"]
    },
    wisconsinInfotextTeletext: {
        table: "Wis_Infotext_Teletext",
        idField: "ID",
        type: "teletext",
        dateField: "Date",
        sampleCondition: `Download_Link IS NOT NULL AND TRIM(CAST(Download_Link AS TEXT)) != ''`,
        columns: ["ID", "Year", "Month", "Date", "Program_Title", "Tape_Type", "Tape_Speed", "Download_Link", "Thumbnail", "Network", "Service_Name", "Notes", "Date_Added", "Recovered_By", "IA_ID", "Teletext_Sample", "Cleaned"]
    }
};


/* RESPONSE HELPER FUNCTIONS */

// & Let any website make requests to the API
function corsHeader() {
    return {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
        "Content-Type": "application/json; charset=utf-8"
    };
}

// & Take JS Date (e.g. 2026-09-20T00:00:00Z) and remove time (e.g. 2026-09-20)
function toDateOnly(date) {
    return date.toISOString().slice(0, 10);
}

// & Retrieve total listing from all samples for the previous day (e.g. if Monday, return totals from Sunday)
function getMarqueeDayRange(now = new Date()) {

    // Use Eastern Time regardless of Cloudflare's server time zone
    const easternDateStr = now.toLocaleDateString("en-CA", { timeZone: "America/New_York" });

    const todayStart = new Date(`${easternDateStr}T00:00:00`);

    // Create copy of "todayStart", then subtract 1 day
    const yesterdayStart = new Date(todayStart);
    yesterdayStart.setDate(todayStart.getDate() - 1);

    // Return date range
    return { dayStart: yesterdayStart, dayEnd: todayStart }
}

// & Convert the data to JSON, set HTTP status, set JSON content type, and add CORS headers
function jsonResponse(data, status = 200) {
    return new Response(JSON.stringify(data), { status, headers: corsHeader() });
}

// & Error response
function errorResponse(message, status = 500) {
    return jsonResponse({ error: message }, status);
}


/* FINDING THE DATASET */

// & Recognize the URL-safe name or actual table name
function getDatasetEntry(datasetName) {
    const normalizedName = String(datasetName ?? "").trim().toLowerCase();

    const entry = Object.entries(tables).find(
        ([key, config]) => key.toLowerCase() === normalizedName || config.table.toLowerCase() === normalizedName
    );

    return entry ? { key: entry[0], config: entry[1] } : null;
}

function getDatasetConfig(datasetName) {
    return getDatasetEntry(datasetName)?.config ?? null;
}


/* PUBLIC SAMPLE IDS (NAT_) */

// & Turn a public NAT ID into the Internet Archive identifier the backend fetches with
// Older samples are mapped in the "sample_ids" table. New uploads use the NAT ID as their IA ID, so they need no mapping.
// USTT_/CATT_ IDs pass through unchanged, so old links keep working.
async function toIaId(db, id) {
    if (!/^NAT_/i.test(id)) return id;
    const row = await db.prepare("SELECT IA_ID FROM sample_ids WHERE NAT_ID = ?").bind(id).first();
    return row?.IA_ID ?? id;
}

// & The reverse: find the public NAT ID for an IA identifier (null if the sample has none yet)
async function toNatId(db, iaID) {
    if (/^NAT_/i.test(iaID)) return iaID;
    const row = await db.prepare("SELECT NAT_ID FROM sample_ids WHERE IA_ID = ?").bind(iaID).first();
    return row?.NAT_ID ?? null;
}

// & SQL pieces that add each row's public NAT ID (only for tables with an "IA_ID" column)
// Older samples: NAT ID from "sample_ids". New uploads: the IA ID itself is the NAT ID.
function natIdSql(config) {
    if (!config.columns.includes("IA_ID")) return { select: "", join: "" };
    return {
        select: `, COALESCE(s.NAT_ID, CASE WHEN SUBSTR(t.IA_ID, 1, 4) = 'NAT_' THEN t.IA_ID END) AS NAT_ID`,
        join: `LEFT JOIN sample_ids AS s ON s.Dataset = '${config.table}' COLLATE NOCASE AND s.Row_ID = t.${config.idField}`
    };
}


/* EXPORT INDIVIDUAL DATASET */

// Build dynamic SQL query
// ^ Show updated records for 7 days
const UPDATED_WINDOW_SECONDS = 7 * 24 * 60 * 60;

// & Convert a date string to UNIX seconds, or null if missing/invalid
function toUnixSeconds(value) {
    if (value === null || value === undefined || String(value).trim() === "") return null;
    const ms = new Date(value).getTime();
    return Number.isNaN(ms) ? null : Math.floor(ms / 1000);
}

// & Sort comparator for two date values. Newest is first and missing/invalid dates are last
function compareDatesDesc(a, b) {
    const aTime = toUnixSeconds(a);
    const bTime = toUnixSeconds(b);
    if (aTime === bTime) return 0;
    if (aTime === null) return 1;
    if (bTime === null) return -1;
    return bTime - aTime;
}

// & Build dynamic SQL query
async function exportTable(db, config) {
    const now = Math.floor(Date.now() / 1000);
    const columns = [...config.columns, "Date_Updated", "Update_Reason"].map(column => `t.${column}`).join(", ");
    const dateField = config.dateField || "Date";
    const nat = natIdSql(config);

    const sql = `
        SELECT ${columns}${nat.select}
        FROM ${config.table} AS t
        ${nat.join}
        ORDER BY t.Year, t.${dateField}
    `;

    const result = await db.prepare(sql).all();

    // Flag each row as new (added in the last 7 days) or updated (edited in the last 7 days)
    return result.results.map(row => {
        const addedSeconds = toUnixSeconds(row.Date_Added);
        const updatedSeconds = toUnixSeconds(row.Date_Updated);

        const addedAge = addedSeconds === null ? null : now - addedSeconds;
        const isNew = addedAge !== null && addedAge >= 0 && addedAge <= NEW_WINDOW_SECONDS;

        const updatedAge = updatedSeconds === null ? null : now - updatedSeconds;
        const isUpdated = !isNew && updatedAge !== null && updatedAge >= 0 && updatedAge <= UPDATED_WINDOW_SECONDS;

        return { ...row, isNew, isUpdated };
    });
}


/* ELECTRA/KEYFAX TRIVIA */

// & Function for Electra/Keyfax trivia pages
async function getElectraKeyfaxTrivia(db) {
    const { results } = await db.prepare(`
        SELECT
            IA_ID AS iaID,
            Year AS year,
            Date_Caption AS caption,
            Contributor AS contributor,
            Image_URL AS imageURL
        FROM Electra_Keyfax_Trivia
        ORDER BY Date_Caption ASC
        `).all();

    return results;
}


/* DATASET COUNTS */

// & Calculate statistics for every dataset
async function getAllCounts(db) {
    const entries = Object.entries(tables);

    // Each query only needs to return two numbers: total records and available samples.
    const statements = entries.map(([, config]) => db.prepare(`
        SELECT COUNT(*) AS total,
            COALESCE(SUM(CASE WHEN ${config.sampleCondition} THEN 1 ELSE 0 END), 0) AS availableSamples
        FROM ${config.table}
    `));

    const results = await db.batch(statements);
    const counts = {};

    entries.forEach(([datasetName], index) => {
        const row = results[index].results[0];
        counts[datasetName] = {
            total: Number(row?.total ?? 0),
            availableSamples: Number(row?.availableSamples ?? 0)
        };
    });

    // & Calculate total number of teletext and text samples
    function sumByType(type) {
        return entries.reduce((totals, [datasetName, config]) => {

            // Make sure the current dataset falls within teletext or text (e.g. "ABC PLUS" shouldn't be a teletext service)
            if (config.type !== type) return totals;
            const dataset = counts[datasetName];

            /*
            * Add totals from all teletext and text tables
            * NOTE: " ?. " is optional chaining. Basically, if a dataset exists, return the total. Otherwise, do not crash
            * Nullish coalescing operator ( ?? ): if value is null or undefined, use 0
            */
            totals.total += dataset?.total ?? 0;

            // Add available samples
            totals.availableSamples += dataset?.availableSamples ?? 0;
            return totals;
        }, { total: 0, availableSamples: 0 });
    }

    return {
        teletext: sumByType("teletext"),
        nonTeletext: sumByType("nonTeletext"),
        epg: sumByType("epg"),
        datasets: counts
    };
}


/* RECENT ADDITIONS */

// & Find recently added records
async function getRecentFromDataset(db, config) {

    // The homepage cards need these columns from every table
    const dateField = config.dateField || "Date";
    const selectColumns = ["Year", "Date_Added", "Recovered_By", "Service_Name"];

    // These are only selected from tables that have them. Text services link with "TEXT1"/"TEXT2" or "HTML_Link"; EPG services link with "Data"
    for (const column of ["IA_ID", "TEXT1", "TEXT2", "HTML_Link", "Data"]) {
        if (config.columns.includes(column)) selectColumns.push(column);
    }

    const columns = selectColumns.map(column => `t.${column}`).join(", ");
    const nat = natIdSql(config);

    const sql = `
        SELECT t.${dateField} AS Date, ${columns}${nat.select}
        FROM ${config.table} AS t
        ${nat.join}
        WHERE t.Date_Added IS NOT NULL
            AND TRIM(CAST(t.Date_Added AS TEXT)) != ''
            AND LOWER(TRIM(CAST(t.Date_Added AS TEXT))) != 'null'
            AND LOWER(TRIM(CAST(t.Date_Added AS TEXT))) != 'n/a'
        ORDER BY t.Date_Added DESC
        LIMIT 30
    `;

    const result = await db.prepare(sql).all();
    return result.results;
}

// & Figure out the 25 newest records across the text service and EPG datasets
async function getRecentAdditions(db) {

    // Teletext samples have their own scroller on the homepage (see getNewestTeletextSamples)
    const entries = Object.entries(tables).filter(([, config]) => config.type !== "teletext");

    // Run the queries concurrently
    const datasetResults = await Promise.all(entries.map(async ([datasetName, config]) => {
        const rows = await getRecentFromDataset(db, config);
        return rows.map(row => ({ ...row, Dataset: datasetName }));
    }));

    const allRecentRows = datasetResults.flat();

    // Sort by Date_Added (newest first), then by sample date as a tie-breaker
    // ! Date_Added needs a time (e.g. "2026-11-19 12:05:00") for same-day additions to come out in the order they were added
    allRecentRows.sort((a, b) => compareDatesDesc(a.Date_Added, b.Date_Added) || compareDatesDesc(a.Date, b.Date));

    // Return the 25 newest additions
    return allRecentRows.slice(0, 25);
}


/* NEWEST TELETEXT SAMPLES */

// ^ Number of cards shown in the homepage "Newest Teletext Samples" scroller
const NEWEST_TELETEXT_LIMIT = 25;

// & Find the newest teletext samples (with thumbnails) across all teletext datasets
async function getNewestTeletextSamples(db) {
    const entries = Object.entries(tables).filter(([, config]) => config.type === "teletext");

    const statements = entries.map(([, config]) => {
        const nat = natIdSql(config);

        // NABTS tables have "NABTS_Stream"; WST tables have "Teletext_Sample". The homepage uses these to link to the right viewer
        const streamColumn = config.isNabts ? "NABTS_Stream" : "Teletext_Sample";
        const hasValue = column => `LOWER(TRIM(COALESCE(CAST(${column} AS TEXT), ''))) NOT IN ('', 'null', 'n/a')`;

        return db.prepare(`
            SELECT t.${config.dateField || "Date"} AS Date, t.Date_Added, t.Recovered_By, t.Service_Name, t.IA_ID, t.Thumbnail, t.${streamColumn}${nat.select}
            FROM ${config.table} AS t
            ${nat.join}
            WHERE ${hasValue("t.Date_Added")}
                AND ${hasValue("t.IA_ID")}
            ORDER BY t.Date_Added DESC
            LIMIT ${NEWEST_TELETEXT_LIMIT}
        `);
    });

    const results = await db.batch(statements);

    return entries
        .flatMap(([key], index) => results[index].results.map(row => ({ ...row, Dataset: key })))
        .sort((a, b) => compareDatesDesc(a.Date_Added, b.Date_Added) || compareDatesDesc(a.Date, b.Date))
        .slice(0, NEWEST_TELETEXT_LIMIT);
}


/* R2 GALLERY MANIFEST */

// & Generate Cloudflare R2 object path for image gallery
function galleryKey(identifier) {
    return `gallery/gallery-${identifier}.json`;
}

// & R2 folder for an EPG dataset's JSON files (StarSight: "starsight/", Gemstar: "gemstar/")
function epgFolder(dataset) {
    return dataset.config.epgFolder ?? dataset.key;
}

// & Generate Cloudflare R2 object path for EPG (StarSight or Gemstar) data
function epgKey(dataset, identifier) {
    return `${epgFolder(dataset)}/${identifier}.json`;
}

// & Get gallery manifests
async function getGalleryManifest(env, identifier) {
    const object = await env.GALLERY.get(galleryKey(identifier));
    if (!object) return null;
    return await object.json();
}

// & Get one EPG JSON file (StarSight or Gemstar)
async function getEpgData(env, dataset, identifier) {
    const object = await env.EPG.get(epgKey(dataset, identifier));
    if (!object) return null;
    return await object.json();
}

// & List the EPG JSON files in R2 for one dataset
async function listEpgFiles(env, dataset) {
    const folder = epgFolder(dataset);
    const ids = [];
    let cursor;

    do {
        const listing = await env.EPG.list({ prefix: `${folder}/`, cursor });

        for (const object of listing.objects) {
            const name = object.key.slice(folder.length + 1);
            if (!name.toLowerCase().endsWith(".json")) continue;

            const fileID = name.slice(0, -".json".length);
            if (SAMPLE_ID_PATTERN.test(fileID)) ids.push(fileID);
        }

        cursor = listing.truncated ? listing.cursor : undefined;
    } while (cursor);

    return ids.sort();
}

// ^ ID pattern for fetching teletext JSON files
const SAMPLE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

// & R2 folder name for NBC Teletext
function r2Folder(dataset) {
    return dataset.config.r2Folder ?? dataset.key;
}

// & Generate R2 object path for teletext JSON
function pagesKey(folder, fileID, extension) {
    return `${folder}/${fileID}.${extension}`;
}

// & List all samples that have available JSON (or T33) files in the R2
async function listSamplesWithPages(env, folder, extension = "json") {
    const ids = [];
    let cursor;

    do {
        const listing = await env.TELETEXT.list({ prefix: `${folder}/`, cursor });

        for (const object of listing.objects) {
            const name = object.key.slice(folder.length + 1);
            if (!name.endsWith(`.${extension}`)) continue;

            const fileID = name.slice(0, -(extension.length + 1));
            if (SAMPLE_ID_PATTERN.test(fileID)) ids.push(fileID);
        }

        cursor = listing.truncated ? listing.cursor : undefined;
    } while (cursor);

    return ids.sort();
}

/* SAMPLE ZIP DOWNLOADS */

// ^ Only redirect to Internet Archive links (so the fallback can't be used to send visitors anywhere else)
const IA_DOWNLOAD_PATTERN = /^https?:\/\/(?:[a-z0-9-]+\.)*archive\.org\//i;

// ^ Parent folder for every ZIP in the ZIPS bucket ("" = no parent folder). Must match --root in scripts/copy-zips-to-r2.mjs
const ZIP_ROOT = "";

// & R2 object path for a sample's ZIP in the ZIPS bucket: "<ZIP_ROOT>/<dataset folder>/<IA ID>.zip"
// The dataset folder is the config's "zipFolder" if set, otherwise the dataset key (e.g. "electra", "nbcTeletext")
// ! Must match ZIP_FOLDERS in scripts/copy-zips-to-r2.mjs
function zipKey(dataset, iaID) {
    const folder = dataset.config.zipFolder ?? dataset.key;
    return [ZIP_ROOT, folder, `${iaID}.zip`].filter(Boolean).join("/");
}

// & Serve a sample's ZIP from R2, or return null if it hasn't been copied there yet
// Supports Range requests, so browsers and download managers can resume large downloads
async function getZipResponse(env, request, dataset, iaID) {
    const object = await env.ZIPS.get(zipKey(dataset, iaID), {
        range: request.headers,
        onlyIf: request.headers
    });

    if (!object) return null;

    const headers = new Headers({ "Access-Control-Allow-Origin": "*" });
    object.writeHttpMetadata(headers);
    headers.set("etag", object.httpEtag);
    headers.set("accept-ranges", "bytes");
    headers.set("cache-control", "public, max-age=86400");

    if (!headers.has("content-type")) headers.set("content-type", "application/zip");

    // The copy script stores the original IA file name; this is only for ZIPs uploaded without one
    if (!headers.has("content-disposition")) headers.set("content-disposition", `attachment; filename="${iaID}.zip"`);

    // The browser's cached copy is still current ("If-None-Match" / "If-Modified-Since")
    if (!("body" in object)) return new Response(null, { status: 304, headers });

    // Partial download (Range request)
    if (request.headers.has("range") && object.range) {
        const range = object.range;
        const start = "suffix" in range ? object.size - range.suffix : (range.offset ?? 0);
        const end = "length" in range && range.length !== undefined ? start + range.length - 1 : object.size - 1;

        headers.set("content-range", `bytes ${start}-${end}/${object.size}`);
        headers.set("content-length", String(end - start + 1));
        return new Response(object.body, { status: 206, headers });
    }

    headers.set("content-length", String(object.size));
    return new Response(object.body, { headers });
}

// ^ Image heading banner for the pre-national launch 1983 ExtraVision samples
const EXTRAVISION_PRELAUNCH_BANNERS = {
    "USTT_CBS-19830315_1": {
        light: "../images/banners/light/ExtraVision-Old_light.png",
        dark: "../images/banners/dark/ExtraVision-Old.png",
        title: "ExtraVision, 1983"
    }
};


/* RECENTLY VIEWABLE SAMPLES */

// ^ Number of rows shown in the homepage "Recently Viewable Samples" table
const RECENT_VIEWABLE_LIMIT = 25;

// & List every stream file in R2 for one dataset, along with when it was uploaded
async function listStreamObjects(env, folder, extension) {
    const objects = [];
    let cursor;

    do {
        const listing = await env.TELETEXT.list({ prefix: `${folder}/`, cursor });

        for (const object of listing.objects) {
            const name = object.key.slice(folder.length + 1);
            if (!name.toLowerCase().endsWith(`.${extension}`)) continue;

            // WST: file name is the IA ID. NABTS: file name is the "NABTS_Stream" value
            objects.push({ fileID: name.slice(0, -(extension.length + 1)), uploaded: object.uploaded });
        }

        cursor = listing.truncated ? listing.cursor : undefined;
    } while (cursor);

    return objects;
}

// & Find the newest stream files across all teletext datasets and attach their database details
async function getRecentViewableSamples(env) {
    const teletextDatasets = Object.entries(tables).filter(([, config]) => config.type === "teletext");

    // List each dataset's folder in R2 concurrently
    const perDataset = await Promise.all(teletextDatasets.map(async ([key, config]) => {
        const extension = config.isNabts ? "t33" : "json";
        const objects = await listStreamObjects(env, r2Folder({ key, config }), extension);
        return objects.map(object => ({ ...object, key, config }));
    }));

    // Newest uploads first, then keep only what the table shows
    const newest = perDataset.flat()
        .sort((a, b) => b.uploaded.getTime() - a.uploaded.getTime())
        .slice(0, RECENT_VIEWABLE_LIMIT);

    if (newest.length === 0) return [];

    // Group the newest files by dataset so each table is queried once
    const byDataset = new Map();
    for (const item of newest) {
        if (!byDataset.has(item.key)) byDataset.set(item.key, []);
        byDataset.get(item.key).push(item);
    }

    const lookups = new Map();

    await Promise.all([...byDataset].map(async ([key, items]) => {
        const config = items[0].config;

        // NABTS_Stream may be stored with or without ".t33", and in any case; compare lowercased without the extension
        // "t." prefixes are needed because "sample_ids" also has an "IA_ID" column
        const matchExpr = config.isNabts
            ? `REPLACE(LOWER(TRIM(CAST(t.NABTS_Stream AS TEXT))), '.t33', '')`
            : `TRIM(CAST(t.IA_ID AS TEXT))`;
        const nat = natIdSql(config);

        const fileIDs = items.map(item => config.isNabts ? item.fileID.toLowerCase() : item.fileID);
        const placeholders = fileIDs.map(() => "?").join(", ");

        const { results } = await env.DB.prepare(`
            SELECT t.${config.dateField || "Date"} AS Date, t.Service_Name, t.Recovered_By, t.IA_ID, ${matchExpr} AS File_ID${nat.select}
            FROM ${config.table} AS t
            ${nat.join}
            WHERE ${matchExpr} IN (${placeholders})
        `).bind(...fileIDs).all();

        for (const row of results ?? []) {
            const lookupKey = `${key}:${row.File_ID}`;
            if (!lookups.has(lookupKey)) lookups.set(lookupKey, row);
        }
    }));

    // Keep the exact R2 upload order (newest first), since "Date_Viewable" alone can't tell same-day uploads apart
    return newest.map(item => {
        const lookupID = item.config.isNabts ? item.fileID.toLowerCase() : item.fileID;
        const row = lookups.get(`${item.key}:${lookupID}`);

        return {
            Dataset: item.key,

            // Both viewers look samples up by IA ID
            IA_ID: row?.IA_ID ?? (item.config.isNabts ? null : item.fileID),

            // Public ID to show and link with (falls back to the IA ID if a sample has no NAT ID yet)
            NAT_ID: row?.NAT_ID ?? null,
            Format: item.config.isNabts ? "T33" : "T34",
            Date: row?.Date ?? null,
            Service_Name: row?.Service_Name ?? null,
            Recovered_By: row?.Recovered_By ?? null,

            // Upload date in Eastern Time, matching the "Date_Added" format (YYYY-MM-DD)
            Date_Viewable: item.uploaded.toLocaleDateString("en-CA", { timeZone: "America/New_York" })
        };
    });
}

// ^ Only these tables will have manifests. First regex is used to control acceptable images. Second regex looks for the ZIP file
const GALLERY_TABLES = ["Acquire", "DaTaVizion", "Edutel", "Electra", "ExtraVision", "Keyfax", "NBC_Teletext", "SSS_Cabletext", "SSS_Teletext", "Virtext", "Wis_Infotext_Teletext"];

// ^ Accepted names: Record-3-12-v1 (NABTS), Page-100-2 (WST), and editor exports such as 100_0000, 100_0000_v1m P100-0000, P110-0000-subpage-1 or Page-101-0000-version-1-of-7
const GALLERY_FILE_PATTERN = /^(?:Record-\d+-\d+(?:-\d+)?-v[A-Za-z0-9]+(?:-\d+)?|Page-\d+-\d+|(?:P|Page-)\d{3}-[0-9A-F]{4}(?:-subpage-\d+)?(?:-version-\d+-of-\d+)?|\d{3}_[0-9A-F]{4}(?:_v\d+[a-z]?)?)\.(?:png|jpg|jpeg|gif)$/i;
const GALLERY_ZIP_PATTERN = /\.zip$/i;

// ^ Gallery images live in the GALLERY bucket under "gallery-images/<IA ID>/..." and are served at "/files/gallery-images/..."
const GALLERY_IMAGE_PREFIX = "gallery-images/";

// & R2 folder holding one sample's gallery images
function galleryImageFolder(identifier) {
    return `${GALLERY_IMAGE_PREFIX}${identifier}/`;
}

// & Public URL for one R2 image key (each path segment is encoded, so spaces, etc. are safe)
function galleryImageUrl(key) {
    return "/files/" + key.split("/").map(segment => encodeURIComponent(segment)).join("/");
}

// & Content type for a gallery image in case it was uploaded without one
function galleryImageContentType(key) {
    const extension = key.slice(key.lastIndexOf(".") + 1).toLowerCase();
    return { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif" }[extension] ?? "application/octet-stream";
}

// & Query all tables to find IA ID
async function getGalleryIdentifiers(db) {
    const statements = GALLERY_TABLES.map(table => db.prepare(`
        SELECT DISTINCT IA_ID FROM ${table}
        WHERE IA_ID IS NOT NULL AND TRIM(CAST(IA_ID AS TEXT)) != ''
    `));

    const results = await db.batch(statements);
    // Create an empty unique collection. Eliminate duplicates
    const identifiers = new Set();

    // Go through each database query result one at a time
    for (const result of results) {

        // Go through each row from each table. Return empty array if nothing exists
        for (const row of result.results ?? []) {

            // If no ID, return an empty string
            const identifier = String(row.IA_ID ?? "").trim();

            // If identifier exists, add it
            if (identifier) identifiers.add(identifier);
        }
    }

    // Spread values fom "Set()" into a new array
    return [...identifiers];
}

// & Look through each table for IA ID
async function getGalleryDatabase(db, identifier) {
    for (const table of GALLERY_TABLES) {
        // Retrieve values from these columns
        const result = await db.prepare(`
            SELECT Recovered_By, Program_Title, Date, Service_Name, Network
            FROM ${table}
            WHERE IA_ID = ?
            LIMIT 1
        `).bind(identifier).all();

        if (result.results?.length) return result.results[0];
    }

    return { Recovered_By: null, Program_Title: null, Date: null, Service_Name: null, Network: null };
}

// & List every image in R2 for one sample to build the image gallery list
// Images can sit in subfolders (e.g. "gallery-images/<id>/<zip name>/Page-100-1.png"), so two captures of the same page don't overwrite each other
async function buildGalleryImageList(env, identifier) {
    const images = [];
    const prefix = galleryImageFolder(identifier);
    let cursor;

    do {
        const listing = await env.GALLERY.list({ prefix, cursor });

        for (const object of listing.objects) {
            const parts = object.key.split("/");

            // Only return the filename
            const baseName = parts[parts.length - 1];

            // Check filename against accepted pattern
            if (!GALLERY_FILE_PATTERN.test(baseName)) continue;

            // "?v=" changes whenever the file is replaced, so caches fetch the new image instead of the old one
            images.push({ filename: baseName, url: `${galleryImageUrl(object.key)}?v=${object.etag.slice(0, 8)}` });
        }

        cursor = listing.truncated ? listing.cursor : undefined;
    } while (cursor);

    return images;
}


/* GENERATING GALLERY MANIFESTS */

// & Generate the image gallery manifest
async function generateGalleryManifest(env, identifier) {

    // Get information about the record and its images in R2
    const databaseMeta = await getGalleryDatabase(env.DB, identifier);
    const images = await buildGalleryImageList(env, identifier);

    if (images.length === 0) throw new Error(`No matching images found in R2 under ${galleryImageFolder(identifier)}`);

    // Create the manifest key/value pair
    const manifest = {
        identifier,
        recovered_by: databaseMeta.Recovered_By ?? null,
        program_title: databaseMeta.Program_Title ?? null,
        date: databaseMeta.Date ?? null,
        service: databaseMeta.Service_Name ?? null,
        network: databaseMeta.Network ?? null,
        images
    };

    await env.GALLERY.put(galleryKey(identifier), JSON.stringify(manifest, null, 4), {
        httpMetadata: { contentType: "application/json; charset=utf-8" }
    });

    return manifest;
}

// & Check if manifest already exists
async function generateSingleGallery(env, identifier, force) {
    const key = galleryKey(identifier);

    // Generate a new manifest if forced; if not forcing, skip generation if manifest exists
    if (!force) {
        const existing = await env.GALLERY.head(key);
        if (existing) return { status: "skipped", reason: "Manifest already exists", identifier, key };
    }

    const manifest = await generateGalleryManifest(env, identifier);
    return { status: "generated", identifier, key, imageCount: manifest.images.length };
}

// & Generate all galleries
async function generateAllGalleries(env, force = false) {
    const identifiers = await getGalleryIdentifiers(env.DB);
    const generated = [];
    const skipped = [];
    const failed = [];

    // ! NOTE: Run one at a time to stay well under the Worker's per-request subrequest limit.
    for (const identifier of identifiers) {
        const key = galleryKey(identifier);

        try {
            if (!force) {
                const existing = await env.GALLERY.head(key);
                if (existing) {
                    skipped.push(identifier);
                    continue;
                }
            }

            console.log(`Generating gallery ${identifier}`);
            const manifest = await generateGalleryManifest(env, identifier);
            generated.push({ identifier, imageCount: manifest.images.length });
        } catch (error) {
            console.error(`Gallery generation failed for ${identifier}:`, error);
            failed.push({ identifier, error: error.message });
        }
    }

    return {
        totalIdentifiers: identifiers.length,
        generatedCount: generated.length,
        skippedCount: skipped.length,
        failedCount: failed.length,
        generated,
        skipped,
        failed
    };
}


/* API REQUEST HANDLER */

// & API router function
async function handleApi(request, env) {
    if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: corsHeader() });
    }

    if (request.method !== "GET") {
        return errorResponse("Method not allowed", 405);
    }

    const url = new URL(request.url);

    // Health check
    if (url.pathname === "/" || url.pathname === "/api") {
        return jsonResponse({ status: "ok" });
    }

    /*
    * API CALL: /api/electra-keyfax-trivia
    * This is called on the "Electra Trivia Pages" page.
    * This fetches all trivia pages found from submitted Electra samples.
    * Note that while Keyfax is listed, there are no trivia pages from Keyfax currently.
    */
    if (url.pathname === "/api/electra-keyfax-trivia") {
        try {
            const triviaPages = await getElectraKeyfaxTrivia(env.DB);
            return jsonResponse(triviaPages);
        } catch (error) {
            console.error("D1 Electra/Keyfax query failed:", error);
            return errorResponse(`Electra/Keyfax query failed: ${error.message}`, 500);
        }
    }

    /*
     * API CALL: /api/counts
     * This is called on the "Other Text Services" and "Services" pages.
     * This fetches the total number of available samples from each database table.
     * It also fetches the total number of teletext and text service samples.
     */
    if (url.pathname === "/api/counts") {
        try {
            const counts = await getAllCounts(env.DB);
            return jsonResponse(counts);
        } catch (error) {
            console.error("D1 counts query failed:", error);
            return errorResponse(`Database counts query failed: ${error.message}`, 500);
        }
    }

    /*
    * API CALL: /api/recent-additions
    * This is called on the homepage.
    * This fetches the 25 most recent text service and EPG additions. Teletext samples come from /api/newest-teletext-samples.
    */
    if (url.pathname === "/api/recent-additions") {
        try {
            const recent = await getRecentAdditions(env.DB);
            return jsonResponse(recent);
        } catch (error) {
            console.error("D1 recent additions query failed:", error);
            return errorResponse(`Database recent additions query failed: ${error.message}`, 500);
        }
    }

    /*
    * API CALL: /api/newest-teletext-samples
    * This is called on the homepage.
    * This fetches the 25 newest teletext samples, with their thumbnails, for the scrolling list.
    */
    if (url.pathname === "/api/newest-teletext-samples") {
        try {
            const response = jsonResponse(await getNewestTeletextSamples(env.DB));
            response.headers.set("cache-control", "public, max-age=300");
            return response;
        } catch (error) {
            console.error("Newest teletext samples query failed:", error);
            return errorResponse(`Newest teletext samples query failed: ${error.message}`, 500);
        }
    }

    /*
    * API CALL: /api/recent-viewable-samples
    * This is called on the homepage.
    * This fetches the newest stream files uploaded to the the R2, meaning they can now be opened in the WST (T34) or NABTS (T33) viewer
    */
    if (url.pathname === "/api/recent-viewable-samples") {
        try {
            const recent = await getRecentViewableSamples(env);
            const response = jsonResponse(recent);
            response.headers.set("cache-control", "public, max-age=300");
            return response;
        } catch (error) {
            console.error("Recent viewable samples lookup failed:", error);
            return errorResponse(`Recent viewable samples lookup failed: ${error.message}`, 500);
        }
    }

    /*
    * API CALL: /api/gallery/generate
    ! This is not meant to be used by the end user.
    ! This is used to generate a manifest for a new record.
    */
    if (url.pathname.startsWith("/api/gallery/generate/")) {
        if (url.searchParams.get("key") !== env.ADMIN_KEY) return errorResponse("Forbidden", 403);
        const identifier = decodeURIComponent(url.pathname.slice("/api/gallery/generate/".length)).trim();

        if (!identifier) return errorResponse("Missing IA ID", 400);

        // This is optional. This would be used to force updates to a specific manifest
        const force = url.searchParams.get("force") === "1";

        try {
            const result = await generateSingleGallery(env, identifier, force);
            return jsonResponse(result);
        } catch (error) {
            console.error(`Gallery generation failed for ${identifier}:`, error);
            return errorResponse(`Gallery generation failed: ${error.message}`, 500);
        }
    }

    /*
    * API CALL: /api/gallery-generate-all
    ! This is not meant to be used by the end user.
    ! This was used to generate all manifests for each record before pushing the code to the site.
    */
    if (url.pathname === "/api/gallery/generate-all") {
        if (url.searchParams.get("key") !== env.ADMIN_KEY) return errorResponse("Forbidden", 403);

        // Again, this is optional; used to force updates to all manifests
        const force = url.searchParams.get("force") === "1";

        try {
            const result = await generateAllGalleries(env, force);
            return jsonResponse(result);
        } catch (error) {
            console.error("Bulk gallery generation failed:", error);
            return errorResponse(`Bulk gallery generation failed: ${error.message}`, 500);
        }
    }

    /*
    * API CALL: /api/marquee/updates
    * This is called on the homepage.
    * This fetches the total number of samples added for each service during the previous day.
    */
    if (url.pathname === "/api/marquee/updates") {
        try {
            const { dayStart, dayEnd } = getMarqueeDayRange();
            const results = [];
            let latestDate = null;

            for (const [key, cfg] of Object.entries(tables)) {
                const { results: rows } = await env.DB.prepare(
                    `SELECT COUNT(*)
                    AS count
                    FROM ${cfg.table}
                    WHERE Date_Added >= ?
                    AND Date_Added < ?`
                ).bind(toDateOnly(dayStart), toDateOnly(dayEnd)).all();

                const count = rows[0]?.count ?? 0;
                if (count > 0) {
                    const displayName = key.replace(/([A-Z])/g, " $1").trim();
                    results.push({ service: displayName, count })
                };

                const { results: maxRows } = await env.DB.prepare(
                    `SELECT MAX(Date_Added) AS maxDate FROM ${cfg.table}`
                ).all();

                const maxDate = maxRows[0]?.maxDate;
                if (maxDate && (!latestDate || maxDate > latestDate)) {
                    latestDate = maxDate;
                }
            }
            return jsonResponse({ dayStart, dayEnd, services: results, lastUpdated: latestDate });
        } catch (error) {
            console.error("D1 marquee updates query failed:", error);
            return errorResponse(`Marquee updates query failed: ${error.message}`, 500);
        }
    }

    /*
    * API CALL: /api/marquee/headlines
    * This is called on the homepage.
    * This fetches the text stored in a Cloudflare KV.
    */
    if (url.pathname === "/api/marquee/headlines") {
        try {
            const headlines = await env.HEADLINES.get("headlines", { type: "json" });
            return jsonResponse(headlines ?? []);
        } catch (error) {
            console.error("KV marquee updates query failed:", error);
            return errorResponse(`Marquee updates query failed: ${error.message}`, 500);
        }
    }

    /*
    * API CALL: /api/teletext/<dataset>/<id>
    * This is called on the "WST Teletext Viewer" page.
    * This fetches the available JSON file for a decoded teletext sample.
    *
    * API CALL: /api/teletext/<dataset>
    * This is called on each "Results" page.
    * This fetches the ID of every sample that has a JSON file, meaning it can be viewed on the "WST Teletext Viewer" page.
    */
    if (url.pathname.startsWith("/api/teletext/")) {
        try {
            const [datasetName, id = "", suffix = "", ...extra] = url.pathname.slice("/api/teletext/".length).split("/").map(part => decodeURIComponent(part).trim());
            const dataset = getDatasetEntry(datasetName);

            if (!dataset || dataset.config.type !== "teletext" || extra.length) {
                return errorResponse(`Unknown teletext dataset: ${datasetName}`, 404);
            }

            const extension = dataset.config.isNabts ? "t33" : "json";

            if (!id) {
                const ids = await listSamplesWithPages(env, r2Folder(dataset), extension);
                return jsonResponse({ dataset: dataset.key, ids });
            }

            if (suffix && suffix !== "meta") return errorResponse("Unknown teletext sub-resource", 404);
            if (!SAMPLE_ID_PATTERN.test(id)) return errorResponse("Invalid sample ID", 400);

            // Accept a NAT ID or an old USTT_/CATT_ ID; everything below uses the IA ID
            const iaID = await toIaId(env.DB, id);

            const row = await env.DB.prepare(`
            SELECT Date, Service_Name, Recovered_By${dataset.config.isNabts ? ", NABTS_Stream" : ""}
            FROM ${dataset.config.table}
            WHERE IA_ID = ?
            LIMIT 1
            `).bind(iaID).first();

            // Metadata-only request (used by the NABTS viewer, separately from the binary stream)
            if (suffix === "meta") {

                // Only samples listed in EXTRAVISION_PRELAUNCH_BANNERS get a banner; the viewer shows nothing for the rest
                const banner = EXTRAVISION_PRELAUNCH_BANNERS[iaID];

                return jsonResponse({
                    title: row ? `${row.Service_Name} - ${row.Date}` : null,
                    contributor: row?.Recovered_By ?? null,
                    fileName: `${iaID}.${extension}`,
                    // Same details the WST viewer gets inside an uncompressed JSON (compressed ones come without them)
                    sample: {
                        date: row?.Date ?? null,
                        service: row?.Service_Name ?? null,
                        recovered_by: row?.Recovered_By ?? null
                    },
                    ...(banner && { bannerLight: banner.light, bannerDark: banner.dark ?? banner.light, bannerTitle: banner.title })
                });
            }

            // NABTS stream names come from the "NABTS_Stream" column; WST streams names come from the "IA_ID" column
            let fileKeyID = iaID;

            // NABTS (.t33) is binary — return it raw rather than parsing as JSON
            if (dataset.config.isNabts) {
                fileKeyID = String(row?.NABTS_Stream ?? "").trim().replace(/\.t33$/i, "");
                if (!fileKeyID) return errorResponse("No T33 filename noted for this sample.", 404)
            }

            const object = await env.TELETEXT.get(pagesKey(r2Folder(dataset), fileKeyID, extension));
            if (!object) return errorResponse("No pages found for this sample", 404);

            // NABTS (.t33) is binary — return it raw rather than parsing as JSON
            if (dataset.config.isNabts) {
                const headers = new Headers(corsHeader());
                headers.set("content-type", "application/octet-stream");
                return new Response(object.body, { headers });
            }

            // Session JSONs from the submission form are stored gzip-compressed and can be hundreds of MB,
            // too big to open in the Worker (128 MB of memory). They're sent as stored and the browser decompresses them.
            // The sample details aren't added to these; the viewer gets them from "/api/teletext/<dataset>/<id>/meta"
            if (object.httpMetadata?.contentEncoding === "gzip") {
                const headers = new Headers(corsHeader());
                headers.set("content-encoding", "gzip");
                headers.set("cache-control", "public, max-age=3600");
                return new Response(object.body, { headers, encodeBody: "manual" });
            }

            const pages = await object.json();
            const response = jsonResponse({
                ...pages,
                sample: {
                    date: row?.Date ?? null,
                    service: row?.Service_Name ?? null,
                    recovered_by: row?.Recovered_By ?? null
                }
            });

            response.headers.set("cache-control", "public, max-age=3600");
            return response;
        } catch (error) {
            console.error("Teletext sample lookup failed:", error);
            return errorResponse(`Teletext sample lookup failed: ${error.message}`, 500);
        }
    }

    /*
    * API CALL: /api/download/<dataset>/<id>
    * This is called by the ZIP icon on each "Results" page.
    * This serves the sample's ZIP from the ZIP's R2 bucket ("<IA ID>.zip").
    * If the ZIP hasn't been copied to R2 yet, the browser is sent to the sample's Internet Archive download link instead.
    */
    if (url.pathname.startsWith("/api/download/")) {
        try {
            const [datasetName, id = "", ...extra] = url.pathname.slice("/api/download/".length).split("/").map(part => decodeURIComponent(part).trim());
            const dataset = getDatasetEntry(datasetName);

            if (!dataset || !dataset.config.columns.includes("Download_Link") || extra.length) {
                return errorResponse(`Unknown dataset: ${datasetName}`, 404);
            }

            if (!id || !SAMPLE_ID_PATTERN.test(id)) return errorResponse("Invalid sample ID", 400);

            // Accept a NAT ID or an old USTT/CATT ID. ZIPs are stored under the IA ID
            const iaID = await toIaId(env.DB, id);

            const zipResponse = await getZipResponse(env, request, dataset, iaID);
            if (zipResponse) return zipResponse;

            // Not in R2 yet: fall back to Internet Archive
            const row = await env.DB.prepare(`
                SELECT Download_Link FROM ${dataset.config.table}
                WHERE IA_ID = ?
                LIMIT 1
            `).bind(iaID).first();

            const iaLink = String(row?.Download_Link ?? "").trim();
            if (!IA_DOWNLOAD_PATTERN.test(iaLink)) return errorResponse("No download available for this sample", 404);

            return Response.redirect(iaLink, 302);
        } catch (error) {
            console.error("ZIP download failed:", error);
            return errorResponse(`ZIP download failed: ${error.message}`, 500);
        }
    }

    /*
    * API CALL: /api/epg/<dataset>/<id>
    * This is called on the StarSight and Gemstar EPG pages (e.g. gemstar-data.html?json=/api/epg/gemstar/<id>).
    * This fetches one EPG JSON file from the R2 ("starsight/<id>.json" or "gemstar/<id>.json").
    *
    * API CALL: /api/epg/<dataset>
    * This fetches the ID of every EPG JSON file for that dataset.
    */
    if (url.pathname.startsWith("/api/epg/")) {
        try {
            const [datasetName, id = "", ...extra] = url.pathname.slice("/api/epg/".length).split("/").map(part => decodeURIComponent(part).trim());
            const dataset = getDatasetEntry(datasetName);

            if (!dataset || dataset.config.type !== "epg" || extra.length) {
                return errorResponse(`Unknown EPG dataset: ${datasetName}`, 404);
            }

            if (!id) {
                const ids = await listEpgFiles(env, dataset);
                return jsonResponse({ dataset: dataset.key, ids });
            }

            // Accept "<id>" or "<id>.json"
            const fileID = id.replace(/\.json$/i, "");
            if (!SAMPLE_ID_PATTERN.test(fileID)) return errorResponse("Invalid sample ID", 400);

            const data = await getEpgData(env, dataset, fileID);
            if (!data) return errorResponse("No EPG data found for this sample", 404);

            const response = jsonResponse(data);
            response.headers.set("cache-control", "public, max-age=3600");
            return response;
        } catch (error) {
            console.error("EPG data lookup failed:", error);
            return errorResponse(`EPG data lookup failed: ${error.message}`, 500);
        }
    }

    /*
    * API CALL: /api/poster?title=<program title>
    * This is called on the StarSight and Gemstar EPG pages.
    * This proxies a title lookup to OMDb server-side so the API key is never given to the browser.
    */
    if (url.pathname === "/api/poster") {
        const title = url.searchParams.get("title");

        if (!title) return errorResponse("Missing 'title' query parameter", 400);

        try {
            const omdbParams = new URLSearchParams({ apikey: env.OMDB_API_KEY, t: title });
            const omdbResponse = await fetch(`https://www.omdbapi.com/?${omdbParams}`);
            const result = await omdbResponse.json();
            const poster = (result.Response === "True" && result.Poster && result.Poster !== "N/A") ? result.Poster : null;
            const response = jsonResponse({ poster });
            response.headers.set("cache-control", "public, max-age=86400");
            return response
        } catch (error) {
            console.error("OMDb poster lookup failed:", error);
            return errorResponse(`Poster lookup failed: ${error.message}`, 500);
        }
    }

    // Call the "getGalleryManifest" function and return the JSON manifest
    if (url.pathname.startsWith("/api/gallery/")) {
        const identifier = decodeURIComponent(url.pathname.slice("/api/gallery/".length)).trim();

        if (!identifier) return errorResponse("Missing Internet Archive identifier", 400);

        try {
            // Accept a NAT ID or an old USTT_/CATT_ ID; manifests are stored under the IA ID
            const iaID = await toIaId(env.DB, identifier);
            const manifest = await getGalleryManifest(env, iaID);
            if (!manifest) return errorResponse("Gallery manifest not found", 404);

            // Include the public NAT ID so the gallery page can show it in the address bar
            return jsonResponse({ ...manifest, nat_id: await toNatId(env.DB, iaID) });
        } catch (error) {
            console.error("Gallery manifest lookup failed:", error);
            return errorResponse(`Gallery manifest lookup failed: ${error.message}`, 500);
        }
    }

    // Dataset endpoints
    if (!url.pathname.startsWith("/api/")) {
        return errorResponse("Not found", 404);
    }

    const datasetName = url.pathname.slice("/api/".length).split("/")[0];
    const config = getDatasetConfig(datasetName);

    if (!config) return errorResponse(`Unknown dataset: ${datasetName}`, 404);

    try {
        const rows = await exportTable(env.DB, config);
        return jsonResponse(rows);
    } catch (error) {
        console.error(`D1 query failed for ${config.table}:`, error);
        return errorResponse(`Database query failed for ${config.table}: ${error.message}`, 500);
    }
}

// Cloudflare Worker entry point
export default {
    async fetch(request, env, ctx) {
        const url = new URL(request.url);

        // Submissions form (POST only. This goes before handleApi(), which only accepts GET)
        if (url.pathname === "/api/submit") {
            return handleSubmit(request, env);
        }

        // Automated submissions. Checked before handleAdmin() and handleApi(), which don't know these routes
        const submissionResponse = await handleSubmissions(request, env, ctx, tables, {
            galleryFilePattern: GALLERY_FILE_PATTERN,

            // Signed-in admin accounts (the same accounts that can open admin.html)
            isAdmin: async (request, env) => (await getSessionUser(request, env))?.is_admin === 1
        });
        if (submissionResponse) return submissionResponse;

        // Login routes are checked first, because handleApi(), again, only accepts GET requests
        if (url.pathname.startsWith("/api/auth/")) {
            const response = await handleAuth(request, env, tables);
            return response ?? errorResponse("Not found", 404);
        }

        // Teletext News routes are checked before the admin and dataset routes: "handleAdmin()"" doesn't know about "/api/admin/news*"", and "handleApi()"" would treat "news" as an unknown dataset
        const newsResponse = await handleNews(request, env, ctx);
        if (newsResponse) return newsResponse;

        // Admin dashboard routes (signed-in admin accounts only)
        if (url.pathname.startsWith("/api/admin/")) {
            const response = await handleAdmin(request, env, tables);
            return response ?? errorResponse("Not found", 404);
        }

        if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
            return handleApi(request, env);
        }

        // Text service HTML files, news images, T33 streams, and StarSight/Gemstar JSON (e.g. /files/gemstar/<id>.json) from R2:
        if (url.pathname.startsWith("/files/")) {
            // The path arrives URL-encoded (a space is "%20"), but R2 keys aren't, so each part is decoded before the lookup
            let key;
            try {
                key = url.pathname.slice("/files/".length).split("/").map(decodeURIComponent).join("/");
            } catch {
                return new Response("Not found", { status: 404 });
            }

            // EPG JSON files (StarSight and Gemstar) are in the EPG bucket
            const isJson = key.toLowerCase().endsWith(".json");

            // T33 files
            const isT33 = key.toLowerCase().endsWith(".t33");

            const isNewsMedia = key.startsWith("news/");

            // Gallery images (e.g. /files/gallery-images/<IA ID>/<zip name>/Page-100-1.png) are in the GALLERY bucket
            const isGalleryImage = key.startsWith(GALLERY_IMAGE_PREFIX);

            // Gallery images rarely change, so serve repeat requests from Cloudflare's edge cache instead of R2
            const cache = caches.default;
            if (isGalleryImage) {
                const cached = await cache.match(request);
                if (cached) return cached;
            }

            const bucket = isGalleryImage ? env.GALLERY : isNewsMedia ? env.NEWS_MEDIA : isJson ? env.EPG : env.TEXT_ARCHIVE;
            const object = await bucket.get(key);
            if (!object) return new Response("Not found", { status: 404 });

            const headers = new Headers({ "Access-Control-Allow-Origin": "*" });
            object.writeHttpMetadata(headers);
            headers.set("etag", object.httpEtag);

            if (!headers.has("content-type")) {
                headers.set("content-type", isGalleryImage
                    ? galleryImageContentType(key)
                    : isJson
                        ? "application/json; charset=utf-8"
                        : isT33
                            ? "application/octet-stream"
                            : "text/html; charset=utf-8");
            }

            if (isGalleryImage) {
                // Browsers keep images for a day; the edge keeps them for a week
                headers.set("cache-control", "public, max-age=86400, s-maxage=604800");
                const response = new Response(object.body, { headers });
                ctx.waitUntil(cache.put(request, response.clone()));
                return response;
            }

            // Archived text-service pages are static HTML. Serve them sandboxed so any script inside can't run or act as the signed-in visitor if a script does happen to run
            if (headers.get("content-type")?.startsWith("text/html")) {
                headers.set("Content-Security-Policy", "sandbox; default-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'");
                headers.set("X-Content-Type-Options", "nosniff");
            }

            return new Response(object.body, { headers });
        }

        return new Response("Not found", { status: 404 });
    },

    // Cron trigger (wrangler.jsonc "triggers"): publish queued submissions
    async scheduled(event, env, ctx) {
        // Every minute: publish the next queued submission
        ctx.waitUntil(processSubmissionQueue(env, tables, { generateGalleryManifest }));
    }
};