// ^ Bootstrap 6 JS module
const BOOTSTRAP_JS = "https://cdn.jsdelivr.net/npm/bootstrap@6.0.0-alpha.2/dist/js/bootstrap.bundle.min.js";
const bootstrapImport = import(BOOTSTRAP_JS);

// & Enabling tooltips
function initTooltips(root) {
    bootstrapImport
        .then(({ Tooltip }) => {
            root.querySelectorAll('[data-bs-toggle="tooltip"]').forEach(el => Tooltip.getOrCreateInstance(el));
        })
        .catch(err => console.error("Could not load Bootstrap tooltips", err));
}

// ^ This and the Tape Value Map below are used to assist screen readers with pronunciation
const SERVICE_SPOKEN_LABELS = {
    KET: "Kentucky Educational Television",
    AGTEXT: "AGH TEXT",
    IPTV: "Iowa Public Television",
    AGIDS: "Agricultural InfoData Service",
    Infotext: "InfoText",
    DaTaVizion: "Data Vision"
};

const TAPE_VALUE_MAPS = {
    BMAX_Name: {
        BMAX: "Betamax",
    },

    BMAX_Speed: {
        BI: "B-1",
        BII: "B-2",
        BIII: "B-3",
    },
};

// ^ Network logos used for Gemstar and StarSight
const NETWORK_LOGOS = {
    "ABC Family": "../images/logos/ABC-Family.png",
    "MTV": "../images/logos/MTV.png",
    "Nickelodeon": "../images/logos/Nickelodeon.png",
    "PBS": "../images/logos/PBS.png"
};

// ^ EPG guide pages and their R2 folders (EPG bucket). "folder: null" keeps StarSight's existing links, which use the Service_Name column as the folder
const EPG_GUIDES = {
    starsight: { page: "starsight-data.html", folder: "starsight" },
    gemstar: { page: "gemstar-data.html", folder: "gemstar" }
};

// ^ Base URL (none since the site is hosted on Cloudflare and will fetch data from there)
const WORKER_BASE = "";

// ^ API call
const API_BASE = `${WORKER_BASE}/api`;

async function renderResults(config) {
    const {
        dataset,
        filterParam,
        filterField,
        groupByField = null,
        groupOrder = null,
        sortSecondaryField = null,
        serviceLabel = null,
        stationLabel = null,
        sortOptions = null,
        affiliateSearch = null,
        columns
    } = config;

    if (!dataset) {
        console.error('renderResults() called without a "dataset" value');
        return;
    }

    const resolvedPath = `${API_BASE}/${dataset}`;

    const heading = document.getElementById('year-heading');
    const countEl = document.getElementById('result-count');
    const container = document.getElementById('results');
    const sortControls = document.getElementById('sort-controls');

    // Read URL parameters
    const params = new URLSearchParams(window.location.search);
    const filterValue = params.get(filterParam);

    let allRows;
    try {
        const response = await fetch(resolvedPath);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        allRows = await response.json();

        if (!Array.isArray(allRows)) {
            throw new Error('API returned an invalid dataset');
        }

    } catch (err) {
        if (container) {
            container.innerHTML = `<p>Could not load results (${escapeHtml(err.message)}).</p>`;
        }

        console.error(`Could not load dataset "${dataset}"`, err)
        return;
    }

    // If no filter is applied, show all rows. Otherwise, filter results depending on the filter the user chooses
    const showAllRows = !filterValue;
    let rows = showAllRows ? allRows.slice() : allRows.filter(r => String(r[filterField] ?? '').includes(String(filterValue)))

    // Default sort by month-group order (if configured) then secondary date field
    function applyDefaultSort(list) {
        return [...list].sort((a, b) => {
            if (showAllRows) {
                return new Date(b.Date_Added) - new Date(a.Date_Added);
            }

            if (groupByField) {
                const aIdx = groupOrder ? groupOrder.indexOf(a[groupByField]) : 0;
                const bIdx = groupOrder ? groupOrder.indexOf(b[groupByField]) : 0;

                if (aIdx !== bIdx) return aIdx - bIdx;
            }

            if (sortSecondaryField) {
                return new Date(a[sortSecondaryField]) - new Date(b[sortSecondaryField]);
            }
            return 0;
        });
    }

    rows = applyDefaultSort(rows);

    // Create the heading for each page
    if (heading) {
        const headingText = showAllRows ? 'All Records' : filterValue;

        // The next few blocks below are for screen readers
        const spokenText = showAllRows
            ? getSpokenText(serviceLabel, stationLabel, 'all records')
            : getSpokenText(serviceLabel, stationLabel, filterValue);

        heading.innerHTML = '';

        // Screen readers read this; the banner/typed text beside it is aria-hidden
        const srSpan = document.createElement('span');
        srSpan.className = 'visually-hidden';
        srSpan.textContent = spokenText;
        heading.appendChild(srSpan);

        // & Typed heading: used for "All Records", non-year filters, or a missing banner image
        const showTypedHeading = () => {
            heading.querySelector('.year-banner')?.remove();
            const visualSpan = document.createElement('span');
            visualSpan.setAttribute('aria-hidden', 'true');
            heading.appendChild(visualSpan);
            LetterReveal.type(visualSpan, headingText);
        };

        // Pick the banner: the All Records banner, or the searched year's banner
        const year = String(filterValue ?? '').trim();
        const bannerName = showAllRows
            ? ALL_SAMPLES_BANNER
            : (/^\d{4}$/.test(year) ? year : null);

        if (bannerName) {
            heading.appendChild(buildYearBanner(bannerName, showTypedHeading));
        } else {
            showTypedHeading();
        }
    }
    if (countEl) {
        countEl.textContent = `${rows.length} result${rows.length === 1 ? '' : 's'} found`;

        // Announce count changes while the user types in the affiliate search
        if (!countEl.hasAttribute('aria-live')) countEl.setAttribute('aria-live', 'polite');
    }

    if (rows.length === 0) {
        container.innerHTML = '<p>No results found.</p>';
        if (sortControls) sortControls.innerHTML = '';
        return;
    }

    renderUpdateAlert(rows, sortSecondaryField ?? 'Date');

    // ^ Affiliate search: which field to search, and the current query (also read from ?affiliate= in the URL)
    // Only offered on All Records; a year/filtered view ignores it, including any ?affiliate= left in the URL
    const affiliateField = showAllRows ? resolveAffiliateField(affiliateSearch, columns) : null;
    const affiliateLabel = affiliateSearch?.label ?? 'Search affiliates with available samples';
    let affiliateQuery = affiliateField ? (params.get('affiliate') ?? '').trim() : '';
    let activeSort = 'default';

    // & Rows after the affiliate search and the chosen sort
    function getVisibleRows() {
        let list = rows;

        if (affiliateField && affiliateQuery) {
            const q = affiliateQuery.toLowerCase();
            list = list.filter(r =>
                rowHasAvailableSample(r) &&
                String(r[affiliateField] ?? '').toLowerCase().includes(q)
            );
        }

        if (activeSort === 'default') return applyDefaultSort(list);

        const opt = sortOptions[Number(activeSort)];
        return sortRowsByField(list, opt.field, opt.type);
    }

    // & Re-draw the table and result count
    function refresh() {
        const visible = getVisibleRows();

        if (countEl) countEl.textContent = `Total result${visible.length === 1 ? '' : 's'}: ${visible.length} `;

        if (visible.length === 0) {
            container.innerHTML = affiliateQuery
                ? `<p>No available samples found for "${escapeHtml(affiliateQuery)}".</p>`
                : '<p>No results found.</p>';
            return;
        }

        // Custom sort overrides month-grouping
        const grouping = (showAllRows || activeSort !== 'default') ? null : groupByField;
        renderTable(visible, columns, grouping, container, dataset);
        initTooltips(container);
    }

    // Clear a page-provided #affiliate-controls container when the search isn't offered
    if (!affiliateField) {
        const existingHost = document.getElementById('affiliate-controls');
        if (existingHost) existingHost.innerHTML = '';
    }

    if (affiliateField) {

        // Only affiliates with at least one available sample are suggested
        const affiliates = [...new Set(
            rows
                .filter(r => rowHasAvailableSample(r) && hasRealValue(r[affiliateField]))
                .map(r => String(r[affiliateField]).trim())
        )].sort((a, b) => a.localeCompare(b));

        if (affiliates.length > 0) {
            buildAffiliateSearch({
                affiliates,
                label: affiliateLabel,
                initialValue: affiliateQuery,
                sortControls,
                container,
                onSearch: value => {
                    affiliateQuery = value;
                    updateUrlParam('affiliate', value);
                    refresh();
                }
            });
        }
    }

    // Sort dropdown field that will only show when viewing all records
    if (sortControls) {
        if (showAllRows && sortOptions && sortOptions.length > 0) {
            sortControls.innerHTML = `
            <form>
                <div class="form-field mb-6">
                <label for="sort-select" class="form-label me-2">Sort by</label>
                <select id="sort-select" class="form-control">
                    <option value="default">Default (Date Added)</option>
                    ${sortOptions.map((opt, i) => `<option value="${i}">${escapeHtml(opt.label)}</option>`).join('')}
                </select>
                </div>
            </form>
            `;

            const sortSelect = document.getElementById('sort-select');

            sortSelect.addEventListener('change', () => {
                activeSort = sortSelect.value;
                refresh();
            });
        } else {
            sortControls.innerHTML = '';
        }
    }

    refresh();
}

// & A row has a downloadable/linked file (ZIP, HTML, TEXT1/TEXT2, or EPG JSON)
function rowHasDownload(row) {
    return hasRealValue(row.Download_Link) || hasRealValue(row.HTML_Link) ||
        hasRealValue(row.TEXT1) || hasRealValue(row.TEXT2) || hasRealValue(row.Data);
}

// * NABTS services (Edutel, ExtraVision, NBC Teletext) use NABTS_Stream; WST services use Teletext_Sample
function rowHasViewableSample(row) {
    const isNabts = row.NABTS_Stream !== undefined;
    const hasSample = isNabts ? hasRealValue(row.NABTS_Stream) : hasRealValue(row.Teletext_Sample);
    return hasSample && hasRealValue(row.IA_ID);
}

// & Used by the affiliate search. Any viewable stream or downloadable file counts as an available sample
function rowHasAvailableSample(row) {
    return rowHasViewableSample(row) || rowHasDownload(row);
}

// ^ Column keys tried, in order, when "affiliateSearch" is true and no column has "renderAffiliate"
const AFFILIATE_FIELD_FALLBACKS = ['Affiliate', 'Station', 'Station_Name', 'Call_Letters'];

function resolveAffiliateField(affiliateSearch, columns) {
    if (!affiliateSearch) return null;
    if (affiliateSearch.field) return affiliateSearch.field;

    const markedColumn = columns.find(c => c.renderAffiliate);
    if (markedColumn) return markedColumn.key;

    const keys = columns.map(c => c.key);
    const fallback = AFFILIATE_FIELD_FALLBACKS.find(k => keys.includes(k));
    if (!fallback) console.warn('affiliateSearch is on, but no affiliate column was found. Pass { field: "..." }.');
    return fallback ?? null;
}

// & Keeps a URL parameter in sync with the search box so filtered views can be shared
function updateUrlParam(name, value) {
    const url = new URL(window.location.href);
    if (value) url.searchParams.set(name, value);
    else url.searchParams.delete(name);
    history.replaceState(null, '', url);
}

// ! Affiliate search field
// & Uses a DIV with the ID "affiliate-controls" if the page has one; otherwise, it's placed directly below the sort controls (or above the results if the page has no sort controls)
function buildAffiliateSearch({ affiliates, label, initialValue, sortControls, container, onSearch }) {
    let host = document.getElementById('affiliate-controls');
    if (!host) {
        host = document.createElement('div');
        host.id = 'affiliate-controls';
        if (sortControls) sortControls.after(host);
        else container?.before(host);
    }

    const count = affiliates.length;
    host.innerHTML = `
        <form role="search" class="mb-3">
            <label for="affiliate-search" class="form-label">${escapeHtml(label)}</label>
            <div class="input-group">
                <input type="search" id="affiliate-search" class="form-control" list="affiliate-options"
                    autocomplete="off" aria-describedby="affiliate-help" value="${escapeHtml(initialValue)}">
            </div>
            <datalist id="affiliate-options">
                ${affiliates.map(a => `<option value="${escapeHtml(a)}"></option>`).join('')}
            </datalist>
            <div class="form-text" id="affiliate-help" style="color: #485dff">${count} affiliate${count === 1 ? ' has' : 's have'} available samples</div>
        </form>
    `;

    const form = host.querySelector('form');
    const input = host.querySelector('#affiliate-search');

    let timer = null;
    const run = () => onSearch(input.value.trim());

    form.addEventListener('submit', e => {
        e.preventDefault();
        clearTimeout(timer);
        run();
    });

    // Short delay so the table doesn't re-draw on every keystroke
    input.addEventListener('input', () => {
        clearTimeout(timer);
        timer = setTimeout(run, 150);
    });
}

// ^ Folder holding the year banners: "dark/1980.png" and "light/1980_light.png"
const YEAR_BANNER_DIR = "../images/banners/years/";

// ^ File name (without ".png" or "_light") of the "All Samples" banner, kept in the same light/dark folders
const ALL_SAMPLES_BANNER = "All-Samples";

// Builds both theme variants of a year banner; CSS shows the one matching data-bs-theme
// onFail runs once if either image is missing, so the page falls back to the typed heading
function buildYearBanner(name, onFail) {
    const wrap = document.createElement('span');
    wrap.className = 'year-banner';
    wrap.setAttribute('aria-hidden', 'true');

    let failed = false;
    const variants = [
        { folder: 'dark', suffix: '', className: 'year-banner-dark' },
        { folder: 'light', suffix: '_light', className: 'year-banner-light' }
    ];

    for (const { folder, suffix, className } of variants) {
        const img = document.createElement('img');
        img.src = `${YEAR_BANNER_DIR}${folder}/${encodeURIComponent(name)}${suffix}.png`;
        img.alt = '';
        img.className = className;
        img.decoding = 'async';
        img.addEventListener('error', () => {
            if (failed) return;
            failed = true;
            onFail();
        }, { once: true });
        wrap.appendChild(img);
    }

    return wrap;
}

// & Handles sorting based on the selected filter
function sortRowsByField(rows, field, type) {
    return [...rows].sort((a, b) => {
        const aVal = a[field];
        const bVal = b[field];

        if (type === 'date') {
            return new Date(aVal) - new Date(bVal);
        }
        if (type === 'number') {
            return Number(aVal) - Number(bVal);
        }
        return String(aVal ?? '').localeCompare(String(bVal ?? ''));
    });
}

// ! Render the table
// Tables with more rows than this get a scrollable wrapper
const SCROLL_ROW_THRESHOLD = 5;

// ! Render the table
function renderTable(rows, columns, groupByField, container, dataset) {
    container.innerHTML = '';
    const headerCells = columns.map(c => `<th scope="col">${escapeHtml(c.label)}</th>`).join('');

    // All records (no grouping): one table
    if (!groupByField) {
        const section = createTableSection(headerCells, columns, 'table-striped all-records');
        const tbody = section.querySelector('tbody');
        rows.forEach(r => appendRow(tbody, r, columns, dataset));
        container.appendChild(section);
        return;
    }

    // Grouped by month: one full-width table per group, stacked vertically
    const groups = new Map();
    for (const r of rows) {
        const key = r[groupByField];
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(r);
    }

    for (const [groupValue, groupRows] of groups) {
        const section = createTableSection(headerCells, columns, '', groupValue);
        const tbody = section.querySelector('tbody');
        groupRows.forEach(r => appendRow(tbody, r, columns, dataset));
        applyScrollIfNeeded(section, groupRows.length, groupValue);
        container.appendChild(section);
    }
}

// & Builds a heading (optional) + table wrapper
function createTableSection(headerCells, columns, extraTableClasses = '', headingText = null) {
    const section = document.createElement('section');
    section.className = 'results-group mb-4';

    const headingHtml = headingText !== null
        ? `<h2 aria-label="Table row month: ${escapeHtml(headingText)}">${escapeHtml(headingText)}</h2>`
        : '';

    const hasFixedWidths = columns.some(c => c.width);
    const colgroup = hasFixedWidths
        ? `<colgroup>${columns.map(c =>
            c.width ? `<col style="width: ${escapeHtml(c.width)}">` : '<col>'
        ).join('')}</colgroup>`
        : '';

    section.innerHTML = `
        ${headingHtml}
        <div class="table-responsive">
            <table class="table table-bordered table-striped align-middle results-table custom-results-table ${hasFixedWidths ? 'fixed-columns' : 'text-nowrap'} ${extraTableClasses}">
                ${colgroup}
                <thead>
                    <tr>${headerCells}</tr>
                </thead>
                <tbody></tbody>
            </table>
        </div>
    `;
    return section;
}

// & Makes the table wrapper scrollable and keyboard-reachable when it has many rows
function applyScrollIfNeeded(section, rowCount, label) {
    if (rowCount <= SCROLL_ROW_THRESHOLD) return;

    const wrapper = section.querySelector('.table-responsive');
    wrapper.classList.add('table-scroll');
    wrapper.setAttribute('tabindex', '0');
    wrapper.setAttribute('role', 'region');
    wrapper.setAttribute('aria-label', `${label} results, scrollable table`);
}

// visibleHtml: the raw HTML that should be seen but not spoken
// spokenText: the plain text a screen reader should say instead
function renderAccessibleCell(visibleHtml, spokenText, extraAttributes = '') {
    return `<td${extraAttributes}><span class="cell-wrap"><span aria-hidden="true" class="table-result">${visibleHtml}</span><span class="visually-hidden">${escapeHtml(spokenText)}</span></span></td>`;
}

// & Same as renderAccessibleCell, but for cells whose content is a link
// The link wraps both spans, so it stays visible to screen readers and its name is the spoken text
// visibleHtml must not contain its own link
function renderAccessibleLinkCell(href, visibleHtml, spokenText, linkClass = 'fg-white', extraAttributes = '') {
    return `<td${extraAttributes}><span class="cell-wrap"><a href="${escapeHtml(href)}" class="${linkClass}"><span aria-hidden="true" class="table-result">${visibleHtml}</span><span class="visually-hidden">${escapeHtml(spokenText)}</span></a></span></td>`;
}

// The ID to show in links: the public NAT ID, or the IA ID for any sample that doesn't have one yet
// The Worker accepts either, so old USTT_/CATT_ links keep working
function getSampleLinkId(row) {
    return String(hasRealValue(row.NAT_ID) ? row.NAT_ID : row.IA_ID).trim();
}

// ^ Month names for the dates in the update alert
const ALERT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// & Format "1985-02-01" as "Feb 01, 1985". Anything else (e.g. an EPG date range) is shown as it's stored
function formatAlertDate(value) {
    const text = String(value).trim();
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
    const month = match ? ALERT_MONTHS[Number(match[2]) - 1] : null;
    return month ? `${month} ${match[3]}, ${match[1]}` : text;
}

// & Format "Date_Updated" as "Dec 27, 2026, 10:54 AM EST" (Eastern Time) or just the date if no time was stored
function formatUpdatedDate(value) {
    const text = String(value).trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return formatAlertDate(text);

    const isPlainTimestamp = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(text);
    const date = new Date(isPlainTimestamp ? `${text.replace(' ', 'T')}Z` : text);
    if (Number.isNaN(date.getTime())) return text;

    return date.toLocaleString('en-US', {
        month: 'short', day: '2-digit', year: 'numeric',
        hour: 'numeric', minute: '2-digit',
        timeZone: 'America/New_York', timeZoneName: 'short'
    });
}

// & Sample name for the update alert, e.g. "ExtraVision (Feb 01, 1985) [NAT_1234567]"
// * Text and EPG services don't have NAT IDs so only the name and date is displayed for those services
function getAlertSampleName(row, dateField) {
    const parts = [String(row.Service_Name ?? '').trim()];
    if (hasRealValue(row[dateField])) parts.push(`(${formatAlertDate(row[dateField])})`);
    if (hasRealValue(row.NAT_ID)) parts.push(`[${String(row.NAT_ID).trim()}]`);
    return parts.filter(Boolean).join(' ');
}

// & Show one alert covering every highlighted "Updated" row on the page
// * "isUpdated" is the same 7-day flag that colors the rows. After that time, the alert goes away
function renderUpdateAlert(rows, dateField) {
    const host = document.getElementById('update-alert');
    if (!host) return;

    host.innerHTML = '';

    const updated = rows
        .filter(row => row.isUpdated === true)
        .sort((a, b) => String(a[dateField] ?? '').localeCompare(String(b[dateField] ?? '')));
    if (updated.length === 0) return;

    // Group the samples by reason so a reason shared by several samples is only listed once
    const samplesByReason = new Map();
    for (const row of updated) {
        if (!hasRealValue(row.Update_Reason)) continue;
        const reason = String(row.Update_Reason).trim();
        if (!samplesByReason.has(reason)) samplesByReason.set(reason, []);

        // Label with the NAT ID or the name and date for services without one
        samplesByReason.get(reason).push(hasRealValue(row.NAT_ID) ? String(row.NAT_ID).trim() : getAlertSampleName(row, dateField));
    }

    // Note which samples each reason is for unless one reason covers every sample listed
    const reasons = [...samplesByReason].map(([reason, samples]) =>
        samples.length === updated.length ? reason : `${samples.join(', ')}: ${reason}`
    );

    const toList = (items, className) =>
        `<ul class="${className}">${items.map(item => `<li>${escapeHtml(item)}</li>`).join('')}</ul>`;

    const samplesIntro = updated.length === 1
        ? 'The following sample has been updated:'
        : 'The following samples have been updated:';
    const reasonsIntro = reasons.length === 1 ? 'The update reason is below:' : 'Update reasons are below:';

    host.innerHTML = `
        <div class="alert theme-info flex-column align-items-stretch">
            <h2 class="alert-heading fs-3 text-center">Recently Updated Samples</h2>
            <hr style="margin-top: 5px" />
            <p class="mb-1">${samplesIntro}</p>
            ${toList(updated.map(row => `${getAlertSampleName(row, dateField)} - Updated ${formatUpdatedDate(row.Date_Updated)}`), reasons.length > 0 ? 'mb-3' : 'mb-0')}
            ${reasons.length > 0 ? `<p class="mb-1">${reasonsIntro}</p>${toList(reasons, 'mb-0')}` : ''}
        </div>`;
}

// Prevent any null or undefined values from being treated as real data
function hasRealValue(v) {
    if (v === null || v === undefined) return false;
    const trimmed = String(v).trim();
    return trimmed !== '' && trimmed.toLowerCase() !== 'null' && trimmed.toLowerCase() !== 'n/a';
}

// ! Create the table rows
function appendRow(tbody, row, columns, dataset) {
    const tr = document.createElement('tr');

    const isNewRecord = row.isNew === true;
    const isUpdatedRecord = !isNewRecord && row.isUpdated === true;

    if (isNewRecord) tr.classList.add('row-new');
    if (isUpdatedRecord) tr.classList.add('row-updated');

    // if (row.isNew) (now - Number(firstSeen)) <= NEW_WINDOW_SECONDS;
    if (!rowHasDownload(row)) tr.classList.add('row-no-download-link');

    // Only WST tables have a "Cleaned" column
    const isNotCleaned = String(row.Cleaned ?? '').trim().toLowerCase() === 'no';
    if (isNotCleaned) tr.classList.add('row-not-cleaned');

    const nonTeletextDirectory = `/files/${encodeURIComponent(row.Service_Name)}/${encodeURIComponent(row.Year)}/`;
    // EPG services (StarSight, Gemstar): which guide page to open and which R2 folder holds the JSON
    const epgGuide = EPG_GUIDES[String(dataset ?? '').toLowerCase()] ?? EPG_GUIDES.starsight;
    const epgDirectory = `/files/${encodeURIComponent(epgGuide.folder ?? row.Service_Name)}/`;

    tr.innerHTML = columns.map(c => {
        // This is for KCET and KET AGTEXT. If the "HTML_Link" column has a value, display it. Otherwise, show an icon
        // The next few "if" statements will have similar functionality
        if (c.renderHTML) {
            if (!row.HTML_Link) {
                const visible = `<i class="bi bi-slash-circle-fill"></i>`;
                return renderAccessibleCell(visible, `${c.label}: No HTML file available`);
            }
            const htmlPath = nonTeletextDirectory + row.HTML_Link;
            const visible = `<i class="bi bi-filetype-html"></i>`;
            return renderAccessibleLinkCell(htmlPath, visible, `${c.label}: Open HTML file`);
        }

        // For ABC PLUS, PENNTEXT, and Wisconsin Infotext, which use TEXT1 and TEXT2
        if (c.renderABCPlus || c.renderWisconsinInfotext) {
            const value = row[c.key];

            if (!value) {
                const visible = `<i class="bi bi-slash-circle-fill"></i>`;
                return renderAccessibleCell(visible, `${c.label}: No HTML file available`);
            }

            const path = nonTeletextDirectory + value;
            const visible = `<i class="bi bi-filetype-html"></i>`;
            return renderAccessibleLinkCell(path, visible, `${c.label}: Open HTML file`);
        }

        // For StarSight and Gemstar, which use their own datasets: link the date to the guide page
        if (c.renderStarSightDate || c.renderEpgDate) {
            const jsonFile = row.Data;
            const dateValue = row[c.key];

            if (!hasRealValue(jsonFile) || !hasRealValue(dateValue)) {
                // const visible = `<i class="bi bi-slash-circle-fill"></i>`;
                const visible = escapeHtml(dateValue ?? '');
                return renderAccessibleCell(visible, `${c.label}: ${dateValue}`);
            }

            // The Data column may hold "2001-12-12.json" or just "2001-12-12"
            const jsonName = String(jsonFile).trim();
            const jsonUrl = epgDirectory + (/\.json$/i.test(jsonName) ? jsonName : `${jsonName}.json`);
            const guidePath = `${epgGuide.page}?json=${encodeURIComponent(jsonUrl)}`;
            const visible = escapeHtml(dateValue);
            return renderAccessibleLinkCell(guidePath, visible, `${c.label}: ${dateValue}. View EPG guide`, 'fg-white fw-bold');
        }

        // Showing ZIP download link for all teletext services
        if (c.renderZip) {
            if (hasRealValue(row.Download_Link)) {
                // Samples with an IA ID download through the Worker, which serves the ZIP from Cloudflare R2
                // (or sends the browser to Internet Archive if the ZIP hasn't been copied to R2 yet)
                const zipHref = hasRealValue(row.IA_ID)
                    ? `${API_BASE}/download/${encodeURIComponent(dataset)}/${encodeURIComponent(getSampleLinkId(row))}`
                    : String(row.Download_Link).trim();
                const visible = `<i class="bi bi-file-zip-fill"></i>`;
                return renderAccessibleLinkCell(zipHref, visible, `${c.label}: Download ZIP file`);
            }

            const visible = `<i class="bi bi-slash-circle-fill"></i>`;
            return renderAccessibleCell(visible, `${c.label}: No download link available`);
        }

        // Show viewable teletext samples
        // * NABTS services (Edutel, ExtraVision, and NBC Teletext) have "NABTS_Stream" as the column name
        if (c.renderTeletext) {
            const isNabts = row.NABTS_Stream !== undefined;
            const hasSample = isNabts ? hasRealValue(row.NABTS_Stream) : hasRealValue(row.Teletext_Sample);

            if (!hasSample || !hasRealValue(row.IA_ID)) {
                const visible = `<i class="bi bi-slash-circle-fill"></i>`;
                return renderAccessibleCell(visible, `${c.label}: Teletext stream not available for viewing`);
            }

            const sampleID = getSampleLinkId(row);
            const viewerPath = isNabts
                ? `nabts-viewer.html?service=${encodeURIComponent(dataset)}&sample=${encodeURIComponent(sampleID)}`
                : `wst-viewer.html?service=${encodeURIComponent(dataset)}&sample=${encodeURIComponent(sampleID)}`;
            const visible = `<img src="../images/teletext-icon.png" alt="" class="max-w-100 w-25" />`;
            return renderAccessibleLinkCell(viewerPath, visible, `${c.label}: View teletext stream`);
        }

        // Displaying the thumbnail for all teletext services
        if (c.renderThumbnail) {
            if (!row.Thumbnail) {
                const visible = `<i class="bi bi-slash-circle-fill"></i>`;
                return renderAccessibleCell(visible, `${c.label}: No thumbnail image available.`);
            }
            const imagePath = row.Thumbnail;
            const visible = `<img src="${escapeHtml(imagePath)}" alt="" role="presentation" class="max-w-100 teletext-preview" data-bs-target="#imageModal" data-bs-caption="${escapeHtml(row.Service_Name)} - ${escapeHtml(row.Date)}">`;
            return renderAccessibleCell(visible, `${c.label}: ${row.Service_Name} index page from ${row.Date}`, ' class="thumbnail-column"');
        }

        // For DaTaVizion, Electra, Keyfax, StarSight, and Gemstar, show the network's logo. Fall back to plain text for any network without one
        if (c.renderNetworkLogo) {
            const network = String(row[c.key] ?? '').trim();
            const spokenNetwork = SERVICE_SPOKEN_LABELS[network] || network;
            const logoPath = c.networkLogos?.[network] ?? NETWORK_LOGOS[network];

            // No logo for this network: show the name as text
            if (!logoPath) {
                return renderAccessibleCell(escapeHtml(network), `${c.label}: ${spokenNetwork}`);
            }

            const visible = `<img src="${escapeHtml(logoPath)}" alt="" role="presentation" class="network-logo">`;
            return renderAccessibleCell(visible, `${c.label}: ${spokenNetwork}`);
        }
        // Only PBS affiliates fill this in; leave the cell empty for every other network
        if (c.renderAffiliate) {
            if (!hasRealValue(row[c.key])) return '<td></td>';
            const affiliate = String(row[c.key]).trim();
            return renderAccessibleCell(escapeHtml(affiliate), `${c.label}: ${affiliate}`);
        }

        // Screen reader guide
        if (c.accessibleMap) {
            const map = TAPE_VALUE_MAPS[c.accessibleMap];
            const spoken = (map && map[row[c.key]]) || row[c.key];
            const visible = escapeHtml(row[c.key]);
            return renderAccessibleCell(visible, `${c.label}: ${spoken}.`);
        }

        /*
        If the "Notes" column in the DB is not empty, make the text bold and create a tooltip.
        Make screen readers read an available tooltip while inside the "Program Title" column.
        */
        if (c.key === 'Program_Title' && String(row.Notes ?? '').trim() !== '') {
            const notes = escapeHtml(row.Notes);
            const title = renderProgramTitles(row[c.key]);
            const spokenTitle = getSpokenProgramTitle(row[c.key]);
            const visible = `${title} <i class="bi bi-info-circle-fill" aria-hidden="true"></i>`;
            const tooltipAttributes = ` class="tape-notes" data-bs-toggle="tooltip" data-bs-html="true" data-bs-title="<h4 class='tooltip-heading'>ARCHIVE NOTE</h4><p class='tooltip-body'>${notes}</p>"`
            return renderAccessibleCell(visible, `${c.label}: ${spokenTitle}. Archive note: ${row.Notes}`, tooltipAttributes);
        }

        if (c.key === 'Program_Title') {
            const visible = renderProgramTitles(row[c.key]);
            const spokenTitle = getSpokenProgramTitle(row[c.key]);
            return renderAccessibleCell(visible, `${c.label}: ${spokenTitle}`);
        }

        // Link the viewable sample, directing to the "Teletext Sample Image Gallery" page, inside the "Date" column
        if (c.key === 'Date') {
            // Only samples with an IA item have a gallery
            if (hasRealValue(row.IA_ID)) {
                const galleryPath = `teletext-sample-image-gallery.html?stream=${encodeURIComponent(getSampleLinkId(row))}`;
                const visible = escapeHtml(row[c.key]);
                return renderAccessibleLinkCell(galleryPath, visible, `${c.label}: ${row[c.key]}. View teletext images.`, 'fg-white fw-bold');
            }
            const visible = escapeHtml(row[c.key]);
            return renderAccessibleCell(visible, `${c.label}: ${row[c.key]}`);
        }

        const visible = escapeHtml(row[c.key]);
        return renderAccessibleCell(visible, `${c.label}: ${row[c.key]}`);
    }).join('');

    tbody.appendChild(tr);

    // For screen readers
    if (isNotCleaned) {
        const firstSr = tr.querySelector('td .visually-hidden');
        if (firstSr) firstSr.textContent = `Sample not yet cleaned. ${firstSr.textContent}`;
    }
}

// Assign specific pronunciations for specific abbreviations and service names
function getSpokenText(serviceLabel, stationLabel, filterValue) {
    const serviceSpoken = serviceLabel ? (SERVICE_SPOKEN_LABELS[serviceLabel] || serviceLabel) : null;
    const stationSpoken = stationLabel ? (SERVICE_SPOKEN_LABELS[stationLabel] || stationLabel) : null;
    const combinedLabel = [stationSpoken, serviceSpoken].filter(Boolean).join(' ');
    const rawText = combinedLabel ? `${combinedLabel} results: ${filterValue}` : filterValue;

    /*
    Screen readers are not pronouncing "records," as in "All Records", correctly.
    It instead pronounces it the way when someone says they're going to "record" something (ree-cord).
    This is a fix for that.
    */
    return rawText.replace(/\bRecords\b/gi, 'Wreckerds');
}

// If there are two or more program titles, they are split with a pipe. This removed the pipe and wraps the other titles to a new line
function splitProgramTitles(rawTitle) {
    return String(rawTitle ?? '').split("|").map(t => t.trim()).filter(t => t !== '');
}

// Join separate program titles with a comma; this is used for screen readers
function getSpokenProgramTitle(rawTitle) {
    return splitProgramTitles(rawTitle).join(', ');
}

// If there are two or more program titles, put them in an unordered list
function renderProgramTitles(rawTitle) {
    const titles = splitProgramTitles(rawTitle);

    if (titles.length <= 1) {
        return escapeHtml(rawTitle);
    }

    const items = titles.map(t => `<li class="multiple-programs fg-white">${escapeHtml(t)}</li>`).join('');
    return `<ul class="mb-0 ps-0 multiple-programs">${items}</ul>`
}

function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    const div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
}