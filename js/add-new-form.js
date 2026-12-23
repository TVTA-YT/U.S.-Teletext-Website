document.addEventListener('DOMContentLoaded', () => {
    const form = document.getElementById('submissionForm');
    const fieldsContainer = document.getElementById('sample-fields');
    const addBtn = document.getElementById('add-sample-btn');
    const summaryEl = document.getElementById('samples-summary');
    const hiddenFieldsContainer = document.getElementById('hidden-fields-container');

    const networkServices = {
        'ABC': ['ABCPLUS', "Gemstar"],
        'CBS': ['ExtraVision', 'Gemstar'],
        'Discovery': ['DaTaVizion'],
        'IPTV': ['IPTVAGIDS'],
        'KET': ['KETAGTEXT'],
        'MTV': ['Gemstar', 'StarSight'],
        'NBC': ['NBCTeletext'],
        'Nickelodeon': ['Gemstar', 'StarSight'],
        'PBS': ['Gemstar', 'SilentRadio', 'StarSight', 'WaveTop'],
        'TBS': ['Electra', 'Keyfax', 'SSSTeletext'],
        'WFLD': ['Keyfax'],
        'WGN': ['Acquire', 'Virtext'],
        'WHA': ['WisInfotext-Text', 'WisInfotext-Teletext'],
        'WHYY': ['PENNTEXT'],
    };

    /*
    * Teletext services are uploaded straight to the site (/api/submissions) instead of Formspree.
    * Each one sends the file its viewer reads plus the ZIP: NABTS sends the raw .t33, WST sends a JSON from the WST editor (the final pages JSON, or a session JSON, which is always reviewed).
    * "dataset" is the key in the Worker's "tables" config, "label" is the service name used in the file name and "Service_Name" column,
    * and "format" decides the viewer file: NABTS = .t33, WST = .json (must match "isNabts" in the Worker's "tables" config)
    */
    const TELETEXT_SERVICES = {
        'Acquire': { dataset: 'acquire', label: 'Acquire', format: 'WST' },
        'DaTaVizion': { dataset: 'datavizion', label: 'DaTaVizion', format: 'WST' },
        'Electra': { dataset: 'electra', label: 'Electra', format: 'WST' },
        'ExtraVision': { dataset: 'extravision', label: 'ExtraVision', format: 'NABTS' },
        'Keyfax': { dataset: 'keyfax', label: 'Keyfax', format: 'WST' },
        'NBCTeletext': { dataset: 'nbcTeletext', label: 'NBC Teletext', format: 'NABTS' },
        'SSSTeletext': { dataset: 'sssTeletext', label: 'SSS Teletext', format: 'WST' },
        'Virtext': { dataset: 'virtext', label: 'Virtext', format: 'WST' },
        'WisInfotext-Teletext': { dataset: 'wisconsinInfotextTeletext', label: 'Wisconsin Infotext', format: 'WST' },
    };

    const AFFILIATE_NETWORKS = ['ABC', 'CBS', 'NBC', 'PBS'];

    // ^ How tape formats are stored in the database ("Tape_Type" column) when they differ from the form's value
    const TAPE_TYPE_VALUES = { 'Betamax': 'BMAX' };

    // Networks whose teletext file names include the affiliate ("YYYY-MM-DD_AFFILIATE_NETWORK_SERVICE"), so it's required for them
    const AFFILIATE_IN_FILE_NAME = ['CBS', 'NBC'];

    const FIELD_NAMES = [
        'network',
        'affiliate',
        'otherNetwork',
        'service',
        'otherService',
        'date',
        'programTitle',
        'tapeType',
        'tapeSpeed',
        'submissionFile',
        'rawFile',
        'zipFile',
        'notes',
        'reviewRequest',
        'noJson',
        'jsonType'
    ];

    const FILE_FIELD_NAMES = ['submissionFile', 'rawFile', 'zipFile'];

    // Checkboxes: stored as true/false
    const CHECKBOX_FIELD_NAMES = ['reviewRequest', 'noJson'];

    // Fields sent to Formspree (the teletext files and the review checkbox never go there)
    const FORMSPREE_FIELD_NAMES = FIELD_NAMES.filter(name => !['rawFile', 'zipFile', 'reviewRequest', 'noJson', 'jsonType'].includes(name));

    // Formspree's limits: 25 MB per file, 10 files per submission, 100 MB for the whole request.
    // The total is kept a little under 100 MB to leave room for the rest of the form
    const MB = 1024 * 1024;
    const MAX_FILE_BYTES = 25 * MB;
    const MAX_FILES = 10;
    const MAX_TOTAL_BYTES = 95 * MB;

    // ^ Teletext uploads: each file goes in its own request, so the limit is per file (MAX_UPLOAD_MB in wrangler.jsonc)
    const TELETEXT_MAX_FILE_BYTES = 500 * MB;

    // ^ Files over this size are sent in parts (Cloudflare refuses single requests over 100 MB). Keep in sync with submissions.js
    const SINGLE_UPLOAD_MAX_BYTES = 95 * MB;

    // ^ Gallery page images inside a teletext ZIP. Keep in sync with GALLERY_FILE_PATTERN in the Worker's index.js (PNG only)
    const GALLERY_FILE_PATTERN = /^(?:Record-\d+-\d+(?:-\d+)?-v[A-Za-z0-9]+(?:-\d+)?|Page-\d+-\d+|(?:P|Page-)\d{3}-[0-9A-F]{4}(?:-subpage-\d+)?(?:-version-\d+-of-\d+)?|\d{3}_[0-9A-F]{4}(?:_v\d+[a-z]?)?)\.png$/i;

    // ^ Gallery images uploaded at the same time
    const IMAGE_UPLOAD_CONCURRENCY = 4;

    // ^ Rough size of one gallery image, only used to move the progress bar while images upload
    const ESTIMATED_IMAGE_BYTES = 40 * 1024;

    const statusEl = document.getElementById('submit-status');
    const progressEl = document.getElementById('upload-progress');
    const progressBar = progressEl.querySelector('.progress-bar');
    const honeypotInput = document.getElementById('website');

    function formatSize(bytes) {
        return bytes >= MB ? `${(bytes / MB).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
    }

    // Messages are announced by screen readers (role="status" in submissions.html)
    function showSubmitStatus(message, type = 'info', extra = null) {
        statusEl.className = message ? `alert theme-${type} mb-3` : 'mb-3';
        statusEl.replaceChildren(...(message ? [message] : []), ...(extra ? [extra] : []));
    }

    function setProgress(percent) {
        const value = Math.max(0, Math.min(100, Math.round(percent)));
        progressEl.hidden = false;
        progressEl.setAttribute('aria-valuenow', String(value));
        progressBar.style.width = `${value}%`;
        progressBar.textContent = `${value}%`;
    }

    function hideProgress() {
        setProgress(0);
        progressEl.hidden = true;
    }

    // The teletext service settings for a sample, or null if it goes to Formspree
    function getTeletextService(sample) {
        return TELETEXT_SERVICES[sample.service] ?? null;
    }

    // The file each format's viewer reads, uploaded through the #rawFile input
    const VIEWER_FILES = {
        NABTS: { extension: '.t33', slot: 'raw', label: 'Raw teletext stream (T33)', help: 'Up to 500 MB.' },
        WST: {
            extension: '.json',
            slot: 'pages',
            label: 'WST Teletext Editor file (JSON)',
            help: 'The final pages JSON or a session JSON, whichever you chose above. Up to 500 MB.'
        },

        // WST without a JSON ("I don't have a JSON" ticked): the T34 is sent and the final pages JSON is made from it during review
        WST_T34: {
            extension: '.t34',
            slot: 'raw',
            label: 'Raw teletext stream (T34)',
            help: 'Up to 500 MB. The final pages JSON will be made from it during review.'
        }
    };

    // |noJson|: the contributor ticked "I don't have a JSON" (WST only)
    function viewerFileFor(teletext, noJson = false) {
        if (teletext.format === 'WST' && noJson) return VIEWER_FILES.WST_T34;
        return VIEWER_FILES[teletext.format];
    }

    // Problems with a list of samples before anything is sent; returns a message, or null if it's fine
    function checkSampleLimits(list) {

        // Formspree samples: Formspree's limits
        const files = list.filter(s => !getTeletextService(s)).map(s => s.submissionFile).filter(Boolean);
        const tooBig = files.find(file => file.size > MAX_FILE_BYTES);

        if (tooBig) {
            return `"${tooBig.name}" is ${formatSize(tooBig.size)}. Files can be up to 25 MB each. ` +
                'Please split them into smaller uploads if possible..';
        }

        if (files.length > MAX_FILES) {
            return `There are ${files.length} files. Up to ${MAX_FILES} can be sent at once, so please submit the rest separately.`;
        }

        const total = files.reduce((sum, file) => sum + file.size, 0);
        if (total > MAX_TOTAL_BYTES) {
            return `These files total ${formatSize(total)}. Up to 95 MB can be sent at once. Please submit them in smaller batches.`;
        }

        // Teletext samples: the right raw file type, a ZIP, and 500 MB per file
        for (const sample of list) {
            const teletext = getTeletextService(sample);
            if (!teletext) continue;

            const viewerFile = viewerFileFor(teletext, sample.noJson);

            if (!sample.rawFile || !sample.rawFile.name.toLowerCase().endsWith(viewerFile.extension)) {
                if (teletext.format !== 'WST') return `${teletext.label} samples need a T33 file for the raw teletext stream.`;
                return sample.noJson
                    ? `${teletext.label} samples without a JSON need the T34 file.`
                    : `${teletext.label} samples need a JSON from the WST Teletext Editor (the final pages JSON or a session JSON). No JSON? Tick "I don't have a JSON" to send the T34 instead.`;
            }
            // A T34 without a JSON hasn't been decoded yet, so it has no ZIP.
            // The ZIP is optional when the sample will be reviewed (it can be made during the review)
            const isWst = teletext.format === 'WST';
            // A session JSON comes before cleanup, so its ZIP is made during the review too
            const isSession = isWst && !sample.noJson && sample.jsonType === 'session';
            const needsZip = !(isWst && sample.noJson) && !isSession;
            const zipOptional = isWst && Boolean(sample.reviewRequest);
            if (needsZip && !(zipOptional && !sample.zipFile)
                && (!sample.zipFile || !sample.zipFile.name.toLowerCase().endsWith('.zip'))) {
                return `${teletext.label} samples need the decoded sample as a ZIP file.`;
            }

            const tooLarge = [sample.rawFile, needsZip ? sample.zipFile : null].filter(Boolean).find(file => file.size > TELETEXT_MAX_FILE_BYTES);
            if (tooLarge) {
                return `"${tooLarge.name}" is ${formatSize(tooLarge.size)}. Teletext files can be up to 500 MB each.`;
            }
        }

        return null;
    }

    // Signed-in contributor with a confirmed name, or null (anyone can still submit without an account)
    let account = null;
    const nameInput = document.getElementById('sumbissionName');
    const nameHelp = document.getElementById('submissionNameHelp');
    const accountBar = document.getElementById('account-bar');

    // If there are multiple samples, they need to be kept in memory.
    let samples = [];
    // This will remain null unless a sample is being edited
    let editingIndex = null;

    // !
    function makeFileList(files) {
        const data = new DataTransfer();
        files.forEach(f => {
            if (f) data.items.add(f);
        });

        return data.files;
    }

    // Update available tape speed options depending on the selected tape format
    function updateTapeSpeedOptions(scope) {
        const tapeTypeSelect = scope.querySelector('.tape-select');
        const tapeSpeedSelect = scope.querySelector('.speed-select');
        const betamaxGroup = tapeSpeedSelect.querySelector('optgroup[label=Betamax]');
        const vhsGroup = tapeSpeedSelect.querySelector('optgroup[label=VHS]');
        const tapeType = tapeTypeSelect.value;
        const currentValue = tapeSpeedSelect.value;

        let activeGroup = null;

        if (tapeType === 'VHS') {
            betamaxGroup.hidden = true;
            betamaxGroup.disabled = true;
            vhsGroup.hidden = false;
            vhsGroup.disabled = false;
            activeGroup = vhsGroup;

        } else if (tapeType === 'Betamax') {
            vhsGroup.hidden = true;
            vhsGroup.disabled = true;
            betamaxGroup.hidden = false;
            betamaxGroup.disabled = false;
            activeGroup = betamaxGroup;

            // No tape format chosen yet; disable the entire tape speed dropdown until the user picks a format first.
        } else {
            betamaxGroup.hidden = false;
            betamaxGroup.disabled = true;
            vhsGroup.hidden = false;
            vhsGroup.disabled = true;
        }

        // Prevent invalid selection
        const stillValid = activeGroup && Array.from(activeGroup.querySelectorAll('option')).some(o => o.value === currentValue);

        if (!stillValid) {
            tapeSpeedSelect.value = '';
        }
    }

    // Show the necessary form fields if a user selects "Other" in the Network section
    function updateOtherNetworkField(scope) {
        const networkSelect = scope.querySelector('.network-select');
        const wrap = scope.querySelector('.other-network-wrap');
        const input = scope.querySelector('.other-network-input');
        const isOther = networkSelect.value === 'Other';

        wrap.classList.toggle('d-none', !isOther);
        input.required = isOther;
        if (!isOther) input.value = '';
    }

    // Change the selected service based on the selected network
    function updateTextService(scope) {
        const networkSelect = scope.querySelector('.network-select');
        const serviceSelectOptions = scope.querySelector('.service-select-options-input');
        const serviceSelect = scope.querySelector('.service-select');
        const hint = scope.querySelector('.service-hint');
        const otherServiceWrap = scope.querySelector('.other-service-wrap');
        const otherServiceInput = scope.querySelector('.other-service-input');
        const allOptions = Array.from(serviceSelect.options).filter(o => o.value !== '');
        const currentValue = serviceSelect.value;

        // Remember the original service options in case someone wants to change the value from "Other" to another network
        if (!serviceSelect.dataset.optionsCached) {
            serviceSelect._allOptionsHTML = serviceSelect.innerHTML;
            serviceSelect.dataset.optionsCached = 'true';
        }

        // If the user chooses "Other", disable the service options, remove the "required" attribute, hide the TBS hint, and show a new form input field for the name of the network
        if (networkSelect.value === 'Other') {
            serviceSelectOptions.hidden = true;
            serviceSelect.disabled = true;
            serviceSelect.required = false;
            serviceSelect.value = '';
            hint.hidden = true;

            otherServiceWrap.classList.remove('d-none');
            otherServiceInput.required = true;
            return;
        }

        // If "Other" is not chosen, don't hide the service options, but keep the new form input hidden
        serviceSelectOptions.hidden = false;
        otherServiceWrap.classList.add('d-none');
        otherServiceInput.required = false;
        otherServiceInput.value = '';

        const validServices = networkServices[networkSelect.value] || [];

        serviceSelect.innerHTML = serviceSelect._allOptionsHTML;

        // Remove invalid services. If not blank and not a valid service for a network, it'll be removed
        Array.from(serviceSelect.options).forEach(opt => {
            if (opt.value !== '' && !validServices.includes(opt.value)) {
                opt.remove();
            }
        });

        serviceSelect.required = true;

        // ABC, CBS, KET, or NBC: exactly one valid service. Auto-select it and lock the field
        if (validServices.length === 1) {
            serviceSelect.value = validServices[0];
            serviceSelect.disabled = true;
            hint.hidden = true;

            // For PBS, TBS, and WHA-TV
            /*
            * TBS: Choose between Electra, Keyfax, or SSS Teletext.
            * PBS: Choose between Gemstar, Silent Radio, StarSight, or WaveTop.
            * WHA-TV: Choose between teletext or text versions of Wisconsin Infotext.
            * There is no default option since these networks used multiple services.
            */
        } else if (validServices.length > 1) {
            serviceSelect.value = validServices.includes(currentValue) ? currentValue : '';
            serviceSelect.disabled = false;
            hint.hidden = false;

        } else {
            serviceSelect.value = '';
            serviceSelect.disabled = true;
            hint.hidden = true;
        }
    }

    // If ABC, CBS, NBC, or PBS are chosen, enable the form affiliate input form field
    function updateAffiliateField(scope) {
        const networkSelect = scope.querySelector('.network-select');
        const affiliateInput = scope.querySelector('.affiliate-input');
        const isEnabled = AFFILIATE_NETWORKS.includes(networkSelect.value);

        affiliateInput.disabled = !isEnabled;

        if (!isEnabled) {
            affiliateInput.value = '';
        }
    }

    // Teletext services get two file inputs (raw stream + ZIP); everything else keeps the single Formspree file input
    function updateFileFields(scope) {
        const networkSelect = scope.querySelector('.network-select');
        const serviceSelect = scope.querySelector('.service-select');
        const affiliateInput = scope.querySelector('.affiliate-input');
        const generalInput = scope.querySelector('#submissionFile');
        const generalWrap = scope.querySelector('#submissionFileWrap') ?? generalInput.parentElement;
        const teletextWrap = scope.querySelector('#teletext-file-submission');
        const rawInput = scope.querySelector('#rawFile');
        const zipInput = scope.querySelector('#zipFile');
        const rawLabel = scope.querySelector('label[for="rawFile"]');
        const rawHelp = scope.querySelector('#rawFileHelp');

        // Remember the label's and help text's original wording to put back when no teletext service is chosen
        rawLabel.dataset.defaultText ??= rawLabel.textContent.trim();
        if (rawHelp) rawHelp.dataset.defaultText ??= rawHelp.textContent.trim();

        const teletext = TELETEXT_SERVICES[serviceSelect.value] ?? null;
        const isWst = teletext?.format === 'WST';

        // "I don't have a JSON" is offered for WST samples only
        const noJsonWrap = scope.querySelector('#noJsonWrap');
        const noJsonInput = scope.querySelector('#noJson');
        if (noJsonWrap && noJsonInput) {
            noJsonWrap.classList.toggle('d-none', !isWst);
            if (!isWst) noJsonInput.checked = false;
        }
        const noJson = Boolean(noJsonInput?.checked);

        // "Which JSON is this?" (final pages or session) is shown for WST samples that send a JSON
        const jsonTypeWrap = scope.querySelector('#jsonTypeWrap');
        const jsonTypeSelect = scope.querySelector('#jsonType');
        if (jsonTypeWrap && jsonTypeSelect) {
            jsonTypeWrap.classList.toggle('d-none', !isWst || noJson);
            if (!jsonTypeSelect.value) jsonTypeSelect.value = 'pages';
        }
        const isSession = isWst && !noJson && jsonTypeSelect?.value === 'session';

        generalWrap.classList.toggle('d-none', Boolean(teletext));
        generalInput.required = !teletext;

        teletextWrap.classList.toggle('d-none', !teletext);
        rawInput.required = Boolean(teletext);


        // Clear the files of the hidden input(s) so they aren't sent by mistake
        if (teletext) {
            generalInput.value = '';

            // The file this service's viewer reads: NABTS = T33, WST = the JSON (or the T34 if there's no JSON)
            const viewerFile = viewerFileFor(teletext, noJson);
            rawInput.accept = viewerFile.extension;
            rawLabel.textContent = viewerFile.label;
            if (rawHelp) rawHelp.textContent = viewerFile.help;

            // A file of the wrong type (e.g. a JSON after switching from Keyfax to NBC Teletext) has to be picked again
            if (rawInput.files.length && !rawInput.files[0].name.toLowerCase().endsWith(viewerFile.extension)) {
                rawInput.value = '';
            }
        } else {
            rawInput.value = '';
            zipInput.value = '';
            rawInput.accept = '.t33, .json';
            rawLabel.textContent = rawLabel.dataset.defaultText;
            if (rawHelp) rawHelp.textContent = rawHelp.dataset.defaultText;
        }

        // The affiliate is part of CBS and NBC teletext file names
        affiliateInput.required = Boolean(teletext) && AFFILIATE_IN_FILE_NAME.includes(networkSelect.value);

        // "Have this sample reviewed" is offered for WST samples only.
        // A T34 without a JSON, or a session JSON, is always reviewed, so the box is ticked and locked for those
        const reviewWrap = scope.querySelector('#reviewRequestWrap');
        const reviewInput = scope.querySelector('#reviewRequest');
        const reviewHelp = scope.querySelector('#reviewRequestHelp');
        if (reviewWrap && reviewInput) {
            reviewWrap.classList.toggle('d-none', !isWst);
            if (reviewHelp) reviewHelp.dataset.defaultText ??= reviewHelp.textContent.trim();

            if (isWst && (noJson || isSession)) {
                if (!reviewInput.disabled) reviewInput.dataset.before = reviewInput.checked ? '1' : '';
                reviewInput.checked = true;
                reviewInput.disabled = true;
                if (reviewHelp) {
                    reviewHelp.textContent = noJson
                        ? 'Samples sent as a T34 are always reviewed, since the final pages JSON is made from the T34 first.'
                        : 'Samples sent as a session JSON are always reviewed, since the final pages JSON is exported from the session first.';
                }
            } else {
                // Put back what the contributor had chosen before the box was locked
                if (reviewInput.disabled) reviewInput.checked = reviewInput.dataset.before === '1';
                reviewInput.disabled = false;
                if (reviewHelp) reviewHelp.textContent = reviewHelp.dataset.defaultText;
                if (!isWst) reviewInput.checked = false;
            }
        }

        // No JSON means the sample hasn't been decoded, so there's no ZIP to send either.
        // With "Have this sample reviewed" ticked, the ZIP is optional (it can be made during the review)
        const zipLabel = scope.querySelector('label[for="zipFile"]');
        const zipHelp = scope.querySelector('#zipFileHelp');
        const reviewTicked = Boolean(scope.querySelector('#reviewRequest')?.checked);
        // A session JSON comes before cleanup, so there's no ZIP yet either (it's made during the review)
        const showZip = Boolean(teletext) && !(isWst && noJson) && !isSession;
        const zipOptional = isWst && reviewTicked;

        const zipWrap = scope.querySelector('#zipFileWrap') ?? zipInput.parentElement;
        zipWrap.classList.toggle('d-none', !showZip);
        zipInput.required = showZip && !zipOptional;
        if (!showZip) zipInput.value = '';
        if (zipLabel) zipLabel.textContent = zipOptional ? 'Decoded sample (ZIP file, optional)' : 'Decoded sample (ZIP file)';
        if (zipHelp) {
            zipHelp.textContent = zipOptional
                ? 'Optional, since this sample will be reviewed. If you leave it out, the ZIP will be made during the review. Up to 500 MB.'
                : 'Up to 500 MB.';
        }
    }

    /* PROGRAM TITLES */

    // Several programs are typed into separate boxes and saved as "Title A | Title B" in the hidden "programTitle" field,
    // so contributors never type the pipe themselves. Works only if submissions.html has #program-title-list
    const programList = document.getElementById('program-title-list');
    const programHidden = fieldsContainer.querySelector('[name="programTitle"]');
    const addProgramBtn = document.getElementById('add-program-btn');

    function programInputs() {
        return programList ? [...programList.querySelectorAll('.program-title-input')] : [];
    }

    // Copy the boxes into the hidden field
    function syncProgramTitles() {
        if (!programList) return;
        programHidden.value = programInputs().map(input => input.value.trim()).filter(Boolean).join(' | ');
    }

    // One row: the text box, plus a Remove button on every row after the first
    function makeProgramRow(value = '') {
        const row = document.createElement('div');
        row.className = 'input-group mb-2 program-title-row';

        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'form-control program-title-input';
        input.value = value;
        row.append(input);

        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'btn btn-outline theme-danger remove-program-btn';
        remove.innerHTML = '<i class="bi bi-x-lg" aria-hidden="true"></i><span class="visually-hidden">Remove program</span>';
        row.append(remove);

        return row;
    }

    // Number the boxes for screen readers ("Program 1", "Program 2" …); only the first one is required
    function relabelProgramRows() {
        programInputs().forEach((input, index) => {
            const number = index + 1;
            input.setAttribute('aria-label', `Program ${number}`);
            input.required = index === 0;
            input.placeholder = index === 0 ? 'e.g. CBS Evening News' : 'Another program';

            const remove = input.parentElement.querySelector('.remove-program-btn');
            remove.hidden = index === 0;
            remove.querySelector('.visually-hidden').textContent = `Remove program ${number}`;
        });
    }

    // Put rows back from a saved value ("A | B" -> two boxes)
    function setProgramTitles(value) {
        if (!programList) return;
        const titles = String(value ?? '').split('|').map(title => title.trim()).filter(Boolean);
        programList.replaceChildren(...(titles.length ? titles : ['']).map(title => makeProgramRow(title)));
        relabelProgramRows();
        syncProgramTitles();
    }

    function addProgramRow() {
        const row = makeProgramRow();
        programList.append(row);
        relabelProgramRows();
        row.querySelector('input').focus();
    }

    if (programList) {
        addProgramBtn?.addEventListener('click', addProgramRow);

        programList.addEventListener('input', (e) => {
            if (!e.target.classList.contains('program-title-input')) return;

            // The pipe separates programs, so it can't be part of a title
            if (e.target.value.includes('|')) e.target.value = e.target.value.replace(/\|/g, '/');
            syncProgramTitles();
        });

        // Enter in a program box adds the next box instead of submitting the whole form
        programList.addEventListener('keydown', (e) => {
            if (e.key !== 'Enter' || !e.target.classList.contains('program-title-input')) return;
            e.preventDefault();
            if (e.target.value.trim()) addProgramRow();
        });

        programList.addEventListener('click', (e) => {
            const remove = e.target.closest('.remove-program-btn');
            if (!remove) return;

            const row = remove.closest('.program-title-row');
            const previous = row.previousElementSibling?.querySelector('input');
            row.remove();
            relabelProgramRows();
            syncProgramTitles();
            previous?.focus();
        });

        setProgramTitles('');
    }

    // Function calls
    function initFields(scope) {
        updateTapeSpeedOptions(scope);
        updateTextService(scope);
        updateAffiliateField(scope);
        updateOtherNetworkField(scope);
        updateFileFields(scope);
    }

    // Take everything in the form and convert them to JavaScript objects
    function readCurrentFields() {
        syncProgramTitles();
        const data = {};
        FIELD_NAMES.forEach(name => {
            const el = fieldsContainer.querySelector(`[name="${name}"], [name="${name}[]"]`);

            if (!el) {
                data[name] = FILE_FIELD_NAMES.includes(name) ? null : '';
                return;
            }

            if (FILE_FIELD_NAMES.includes(name)) {
                data[name] = el.files && el.files.length ? el.files[0] : null;
            } else if (CHECKBOX_FIELD_NAMES.includes(name)) {
                data[name] = el.checked;
            } else {
                data[name] = el.value;
            }
        });
        return data;
    }

    // Take the JavaScript objects and write them back into the form
    function writeFields(data) {
        FIELD_NAMES.forEach(name => {
            const el = fieldsContainer.querySelector(`[name="${name}"], [name="${name}[]"]`);
            if (!el) return;

            if (FILE_FIELD_NAMES.includes(name)) {
                el.value = '';
                el.files = makeFileList(data[name] ? [data[name]] : []);
            } else if (CHECKBOX_FIELD_NAMES.includes(name)) {
                el.checked = Boolean(data[name]);
            } else {
                el.value = data[name] || '';
            }
        });
        setProgramTitles(data.programTitle);
        initFields(fieldsContainer);
    }

    // Clear the current form
    function clearFields() {
        fieldsContainer.querySelectorAll('input, textarea').forEach(el => {
            if (el.type === 'checkbox') el.checked = false;
            else el.value = '';
        });
        fieldsContainer.querySelectorAll('select').forEach(el => { el.selectedIndex = 0 });
        setProgramTitles('');
        initFields(fieldsContainer);
    }

    // Name of the file(s) attached to a sample, for the list and the account log
    function fileLabelFor(s) {
        if (getTeletextService(s)) {
            return [s.rawFile, s.zipFile].filter(Boolean).map(f => `${f.name} (${formatSize(f.size)})`).join(' + ') || 'No file attached';
        }
        return s.submissionFile ? `${s.submissionFile.name} (${formatSize(s.submissionFile.size)})` : 'No file attached';
    }

    // Display every sample a user has created inside a compact container and give them the option to edit or remove a sample
    function renderSummary() {
        summaryEl.innerHTML = '';
        if (samples.length === 0) return;

        const list = document.createElement('div');
        list.className = 'list-group';

        samples.forEach((s, i) => {
            const row = document.createElement('div');
            row.className = 'list-group-item d-flex justify-content-between align-items-center';

            const networkLabel = s.network === 'Other' ? s.otherNetwork : s.network;
            const serviceLabel = s.service === 'Other' || !s.service ? s.otherService : s.service;
            const fileLabel = fileLabelFor(s);

            // Sample row label (i.e. CBS - ExtraVision - "Program Title")
            row.innerHTML = `
            <span>Sample ${i + 1}: ${networkLabel} - ${serviceLabel} -- ${s.date} -- "${s.programTitle}" -- ${fileLabel}${s.noJson ? ' -- T34 (no JSON), will be reviewed' : s.jsonType === 'session' && getTeletextService(s)?.format === 'WST' ? ' -- session JSON, will be reviewed' : s.reviewRequest ? ' -- review requested' : ''}</span>
            <span>
                <button type="button" class="btn btn-sm btn-outline theme-secondary edit-sample" data-index="${i}">Edit</button>
                <button type="button" class="btn btn-sm btn-outline theme-danger remove-sample" data-index="${i}">Remove</button>
            </span>
            `;
            list.appendChild(row)
        });
        summaryEl.appendChild(list);
    }

    // Add current submission form to list if submitting multiple samples
    addBtn.addEventListener('click', () => {
        const invalid = fieldsContainer.querySelector(':invalid');

        if (invalid) {
            invalid.reportValidity();
            invalid.focus();
            return;
        }

        const data = readCurrentFields();

        // Catch files that would be refused now, instead of after a long upload
        const updatedList = editingIndex !== null
            ? samples.map((s, i) => (i === editingIndex ? data : s))
            : [...samples, data];
        const problem = checkSampleLimits(updatedList);

        if (problem) {
            showSubmitStatus(problem, 'warning');
            return;
        }

        showSubmitStatus('');

        if (editingIndex !== null) {
            samples[editingIndex] = data;
            editingIndex = null;
            addBtn.textContent = 'Add to List';
        } else {
            samples.push(data);
        }

        clearFields();
        renderSummary();
    });

    // Log the submit button
    const submitBtn = form.querySelector('button[type="submit"]');

    // Strip the "required" attribute from those specific elements after a submission is added to the list.
    // They're remembered so they can be put back if the page stays open (e.g. after a failed upload)
    let strippedRequired = [];

    submitBtn.addEventListener('click', () => {
        if (samples.length === 0) return;

        strippedRequired = Array.from(fieldsContainer.querySelectorAll('[required]'));
        strippedRequired.forEach(el => {
            el.required = false;
        });
    });

    function restoreRequired() {
        strippedRequired.forEach(el => { el.required = true; });
        strippedRequired = [];
    }

    // Trigger all delete or edit buttons for each sample (if multiple)
    summaryEl.addEventListener('click', (e) => {
        const i = e.target.dataset.index;
        if (i === undefined) return;

        if (e.target.classList.contains('remove-sample')) {
            samples.splice(i, 1);

            if (editingIndex !== null) {
                editingIndex = null;
                addBtn.textContent = 'Add to List';
                clearFields();
            }
            renderSummary();
        }

        if (e.target.classList.contains('edit-sample')) {
            writeFields(samples[i]);
            editingIndex = Number(i);
            addBtn.textContent = `Update sample ${Number(i) + 1}`;
        }
    });

    // Check which form fields have changed
    fieldsContainer.addEventListener('change', (e) => {
        if (e.target.classList.contains('network-select')) {
            updateTextService(fieldsContainer);
            updateAffiliateField(fieldsContainer);
            updateOtherNetworkField(fieldsContainer);
            updateFileFields(fieldsContainer);
        }

        if (e.target.id === 'noJson' || e.target.id === 'reviewRequest' || e.target.id === 'jsonType') {
            updateFileFields(fieldsContainer);
        }

        if (e.target.classList.contains('service-select')) {
            updateFileFields(fieldsContainer);
        }

        if (e.target.classList.contains('tape-select')) {
            updateTapeSpeedOptions(fieldsContainer);
        }
    });

    /* CONTRIBUTOR ACCOUNTS */

    // Show who is signed in and, if their name is confirmed, fill in and lock the uploader name field
    async function initAccount() {
        if (!window.NatAccount) return;
        const { getMe, signOut, el } = window.NatAccount;
        const me = await getMe();

        if (!me.loggedIn) {
            accountBar.replaceChildren(el('p', { className: 'mb-0 text-center' }, [
                'Contributed before? ',
                el('a', { href: 'login.html?next=submissions.html' }, 'Sign in'),
                ' to have your name filled in and follow your submissions on ',
                el('a', { href: 'my-submissions.html' }, 'My Submissions'),
                '. An account is optional.'
            ]));
            return;
        }

        const signOutBtn = el('button', { type: 'button', className: 'btn btn-link p-0 align-baseline' }, 'Sign out');
        signOutBtn.addEventListener('click', async () => {
            await signOut();
            window.location.reload();
        });

        // Name not set up yet, or waiting for confirmation: the form works as before
        if (me.nameStatus !== 'active') {
            accountBar.replaceChildren(el('p', { className: 'mb-0 text-center' }, [
                `Signed in as ${me.email}. `,
                me.nameStatus === 'pending'
                    ? 'Your contributor name is awaiting confirmation, so please type it below for now. '
                    : el('a', { href: 'login.html?next=submissions.html' }, 'Finish setting up your contributor name.'),
                ' ',
                signOutBtn
            ]));
            return;
        }

        account = me;

        accountBar.replaceChildren(el('p', { className: 'mb-0 text-center' }, [
            'Signed in as ',
            el('strong', { text: me.name }),
            me.anonymous ? ' (credited as Anonymous)' : '',
            '. ',
            el('a', { href: 'my-submissions.html' }, 'My Submissions'),
            ' · ',
            signOutBtn
        ]));

        // "Anonymous" or the contributor name, decided by the account's setting.
        // defaultValue keeps it in place when "Reset Fields" is pressed
        const credit = me.creditName ?? me.name;
        nameInput.value = credit;
        nameInput.defaultValue = credit;
        nameInput.readOnly = true;
        nameHelp.textContent = me.anonymous
            ? 'You\'ve chosen to stay anonymous, so your samples are credited as "Anonymous". You can change this on the My Submissions page.'
            : 'Filled in from your account. To be credited as "Anonymous" instead, change it on the My Submissions page.';
    }

    // The details of one sample as stored in the account's submission log
    function toLogEntry(s) {
        const teletext = getTeletextService(s);

        return {
            network: s.network === 'Other' ? s.otherNetwork : s.network,
            service: s.service || s.otherService,
            date: s.date,
            programTitle: s.programTitle,
            tapeType: s.tapeType,
            tapeSpeed: s.tapeSpeed,
            fileName: teletext
                ? [s.rawFile, s.zipFile].filter(Boolean).map(f => f.name).join(', ')
                : (s.submissionFile ? s.submissionFile.name : '')
        };
    }

    /* SENDING TO FORMSPREE (text, EPG, and other non-teletext services) */

    // Sends the form to Formspree in the background, with upload progress.
    // Resolves to { ok, status, message } and never throws
    function sendToFormspree(formData) {
        return new Promise(resolve => {
            const xhr = new XMLHttpRequest();
            xhr.open('POST', form.action);

            // Asks Formspree for a JSON answer instead of its "thank you" page
            xhr.setRequestHeader('Accept', 'application/json');

            xhr.upload.addEventListener('progress', event => {
                if (event.lengthComputable) setProgress((event.loaded / event.total) * 100);
            });

            xhr.addEventListener('load', () => {
                let body = {};
                try { body = JSON.parse(xhr.responseText || '{}'); } catch { /* Cloudflare error pages aren't JSON */ }

                const formspreeMessage = Array.isArray(body.errors)
                    ? body.errors.map(error => error.message).filter(Boolean).join(' ')
                    : (body.error || '');

                resolve({ ok: xhr.status >= 200 && xhr.status < 300, status: xhr.status, message: formspreeMessage });
            });

            // No answer at all: offline, or the upload was cut off (often because it was too large or too slow)
            xhr.addEventListener('error', () => resolve({ ok: false, status: 0, message: '' }));
            xhr.addEventListener('timeout', () => resolve({ ok: false, status: 0, message: '' }));

            xhr.send(formData);
        });
    }

    // A clear explanation for each way Formspree can refuse an upload
    function failureMessage(result) {
        if (result.status === 413) {
            return 'The uploaded file(s) is/are too large to be processed by the backend. Please submit fewer or smaller files at a time (up to 25 MB each, 95 MB in total).';
        }
        if (result.status === 429) {
            return 'Too many submissions were sent in a short time. Please wait a few minutes and try again.';
        }
        if (result.status === 0) {
            return 'The upload didn\'t finish. Check your connection and try again. Large uploads on slow connections can time out. Try submitting fewer files at a time.';
        }
        if (result.status === 403 && !result.message) {
            return 'The anti-spam check didn\'t pass. Please complete the check above the Submit button again and resubmit.';
        }

        const detail = result.message ? `: ${result.message.trim().replace(/[.!?]?$/, '.')}` : '.';
        return `The submission couldn't be sent${detail} Please try again.`;
    }

    // Single-use anti-spam token: needs a fresh one after every attempt
    function resetTurnstile() {
        try { window.turnstile?.reset(); } catch { /* widget not on the page */ }
    }

    // Send the Formspree samples (same as before). Resolves to { ok, status, message }
    async function sendFormspreeSamples(list, logged) {
        hiddenFieldsContainer.innerHTML = '';
        list.forEach(s => {
            FORMSPREE_FIELD_NAMES.forEach(name => {
                if (FILE_FIELD_NAMES.includes(name)) {
                    const fileInput = document.createElement("input");
                    fileInput.type = "file";
                    fileInput.name = `${name}[]`;
                    fileInput.hidden = true;
                    fileInput.files = makeFileList(s[name] ? [s[name]] : []);
                    hiddenFieldsContainer.appendChild(fileInput);
                } else {
                    const input = document.createElement('input');
                    input.type = 'hidden';
                    input.name = `${name}[]`;
                    input.value = s[name] || '';
                    hiddenFieldsContainer.appendChild(input);
                }
            });
        });

        // The reference code and verified name are included in the Formspree email so it can be matched to the account
        // accountName is the real contributor name, so you can tell who sent an "Anonymous" submission.
        // creditAs is what to put in "Recovered By" when it's added to the archive
        if (account) {
            const extras = {
                submissionRef: logged ? logged.ref : 'not recorded',
                accountName: logged ? logged.name : account.name,
                creditAs: logged ? logged.creditName : (account.creditName ?? account.name)
            };
            Object.entries(extras).forEach(([name, value]) => {
                const input = document.createElement('input');
                input.type = 'hidden';
                input.name = name;
                input.value = value;
                hiddenFieldsContainer.appendChild(input);
            });
        }

        // Everything in the form, including the hidden fields above and the anti-spam token.
        // The teletext file inputs are left out: those files are never sent to Formspree
        const formData = new FormData(form);
        formData.delete('rawFile');
        formData.delete('zipFile');

        setProgress(0);
        const sent = await sendToFormspree(formData);
        hideProgress();
        hiddenFieldsContainer.innerHTML = '';
        return sent;
    }

    /* SENDING TELETEXT SAMPLES TO THE SITE (/api/submissions) */

    // Send JSON to the Worker. Resolves to { ok, status, data } and never throws
    async function postJson(url, body, headers = {}) {
        try {
            const response = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...headers },
                body: body === undefined ? undefined : JSON.stringify(body)
            });
            const data = await response.json().catch(() => ({}));
            return { ok: response.ok, status: response.status, data };
        } catch {
            return { ok: false, status: 0, data: {} };
        }
    }

    // Upload one file with progress. onBytes(loaded) reports this file's uploaded bytes. Throws with the Worker's message on failure
    function putFile(url, file, headers, onBytes = () => { }) {
        return new Promise((resolve, reject) => {
            const xhr = new XMLHttpRequest();
            xhr.open('PUT', url);
            Object.entries(headers).forEach(([name, value]) => xhr.setRequestHeader(name, value));

            xhr.upload.addEventListener('progress', event => {
                if (event.lengthComputable) onBytes(event.loaded);
            });

            xhr.addEventListener('load', () => {
                let body = {};
                try { body = JSON.parse(xhr.responseText || '{}'); } catch { /* not JSON */ }

                if (xhr.status >= 200 && xhr.status < 300) {
                    onBytes(file.size);
                    resolve(body);
                } else {
                    reject(new Error(body.error || `Upload failed (${xhr.status})`));
                }
            });

            const connectionLost = () => reject(new Error('The upload didn\'t finish. Check your connection and try again.'));
            xhr.addEventListener('error', connectionLost);
            xhr.addEventListener('timeout', connectionLost);

            xhr.send(file);
        });
    }

    // Find the gallery page images inside a teletext ZIP (opened in the browser with JSZip)
    async function findGalleryImages(zipFile) {
        if (!window.JSZip) throw new Error('The ZIP reader didn\'t load. Please reload the page and try again.');

        let zip;
        try {
            zip = await window.JSZip.loadAsync(zipFile);
        } catch {
            throw new Error(`"${zipFile.name}" couldn't be opened as a ZIP file.`);
        }

        const images = [];
        zip.forEach((path, entry) => {
            if (entry.dir) return;

            const fileName = path.split('/').pop();
            if (GALLERY_FILE_PATTERN.test(fileName)) images.push({ path, entry });
        });
        return images;
    }

    // Make sure a WST file looks like a JSON export from the editor (an object), before uploading it.
    // Only its first and last characters are read: a session JSON can be hundreds of MB, too big to parse in the browser
    async function checkPagesJson(file) {
        const start = (await file.slice(0, 1024).text()).replace(/^\uFEFF/, '').trimStart();
        const end = (await file.slice(Math.max(0, file.size - 1024)).text()).trimEnd();

        if (!start.startsWith('{') || !end.endsWith('}')) {
            throw new Error(`"${file.name}" isn't a JSON export from the WST Teletext Editor. Export it again and try once more.`);
        }
    }

    // Compress a file with gzip (WST JSONs shrink a lot). Returns a Blob, or the file itself if the browser can't compress
    async function gzipFile(file) {
        if (!window.CompressionStream) return { blob: file, compressed: false };

        const stream = file.stream().pipeThrough(new CompressionStream('gzip'));
        return { blob: await new Response(stream).blob(), compressed: true };
    }

    // Upload a raw file, ZIP, or WST JSON. Over 95 MB, it's sent in parts of the size the Worker asks for
    async function uploadSlotFile(base, slot, blob, fileName, headers, onBytes) {
        const fileHeaders = { ...headers, 'X-File-Name': fileName };

        if (blob.size <= SINGLE_UPLOAD_MAX_BYTES) {
            return putFile(`${base}/files/${slot}`, blob, fileHeaders, onBytes);
        }

        const started = await postJson(`${base}/files/${slot}/parts`, undefined, { ...fileHeaders, 'X-File-Size': String(blob.size) });
        if (!started.ok) throw new Error(started.data.error || `"${fileName}" couldn't be uploaded`);

        const { uploadId, partSize } = started.data;
        const query = `uploadId=${encodeURIComponent(uploadId)}`;
        const parts = [];

        for (let offset = 0, partNumber = 1; offset < blob.size; offset += partSize, partNumber++) {
            const sentBefore = offset;
            const part = await putFile(`${base}/files/${slot}/parts?${query}&part=${partNumber}`,
                blob.slice(offset, offset + partSize), headers, loaded => onBytes(sentBefore + loaded));
            parts.push({ partNumber: part.partNumber, etag: part.etag });
        }

        const finished = await postJson(`${base}/files/${slot}/parts/complete?${query}`, { parts }, headers);
        if (!finished.ok) throw new Error(finished.data.error || `"${fileName}" couldn't be uploaded`);

        onBytes(blob.size);
        return finished.data;
    }

    // A Turnstile token for the teletext upload. If Formspree already used the token, ask for a new check and wait for it
    async function getTurnstileToken(alreadyUsed) {
        if (!window.turnstile) return '';
        if (alreadyUsed) resetTurnstile();

        const started = Date.now();
        let askedAgain = false;

        // Wait up to 3 minutes
        while (Date.now() - started < 3 * 60 * 1000) {
            const token = window.turnstile.getResponse();
            if (token) return token;

            if (!askedAgain && Date.now() - started > 3000) {
                showSubmitStatus('Please complete the anti-spam check above the Submit button again to upload the teletext samples.', 'warning');
                askedAgain = true;
            }
            await new Promise(resolve => setTimeout(resolve, 500));
        }
        return '';
    }

    // Upload one teletext sample: create it, send the raw file, ZIP, and gallery images, then mark it complete
    async function uploadTeletextSample(item, batchToken, logged, onProgress) {
        const { sample, teletext, images } = item;

        const created = await postJson('/api/submissions', {
            dataset: teletext.dataset,
            batchToken,
            contributorName: nameInput.value.trim(),
            contributorEmail: account?.email ?? '',
            accountRef: logged?.ref ?? '',
            requestReview: Boolean(sample.reviewRequest),
            t34Only: teletext.format === 'WST' && Boolean(sample.noJson),
            jsonType: teletext.format === 'WST' && !sample.noJson && sample.jsonType === 'session' ? 'session' : 'pages',
            fields: {
                Date: sample.date,
                Network: sample.network === 'Other' ? sample.otherNetwork : sample.network,
                Affiliate: sample.affiliate,
                Service_Name: teletext.label,
                Program_Title: sample.programTitle,
                Tape_Type: TAPE_TYPE_VALUES[sample.tapeType] ?? sample.tapeType,
                Tape_Speed: sample.tapeSpeed,
                Notes: sample.notes
            }
        });

        if (!created.ok) {
            const details = created.data.details ? ` (${created.data.details.join(', ')})` : '';
            throw new Error((created.data.error || 'The sample couldn\'t be created') + details);
        }

        const { id, uploadToken, fileBase } = created.data;
        const auth = { 'X-Upload-Token': uploadToken };

        const base = `/api/submissions/${id}`;

        // NABTS: the .t33 ("raw"). WST: the JSON ("pages"), gzip-compressed, or the T34 ("raw") if there's no JSON
        const viewerHeaders = item.viewerCompressed ? { ...auth, 'X-Content-Encoding': 'gzip' } : auth;
        await uploadSlotFile(base, viewerFileFor(teletext, sample.noJson).slot, item.viewerBlob, sample.rawFile.name,
            viewerHeaders, loaded => onProgress('raw', loaded));

        // T34-only samples have no ZIP yet
        const zipLater = teletext.format === 'WST' && (sample.noJson || sample.jsonType === 'session');
        if (sample.zipFile && !zipLater) {
            await uploadSlotFile(base, 'zip', sample.zipFile, sample.zipFile.name, auth, loaded => onProgress('zip', loaded));
        }

        // Gallery images, a few at a time
        const queue = [...images];
        let imagesSent = 0;

        async function imageWorker() {
            while (queue.length) {
                const image = queue.shift();
                const data = await image.entry.async('uint8array');
                const blob = new Blob([data], { type: 'image/png' });

                await putFile(`/api/submissions/${id}/images`, blob, { ...auth, 'X-File-Path': image.path });
                onProgress('images', ++imagesSent);
            }
        }
        await Promise.all(Array.from({ length: Math.min(IMAGE_UPLOAD_CONCURRENCY, images.length) }, imageWorker));

        const completed = await postJson(`/api/submissions/${id}/complete`, undefined, auth);
        if (!completed.ok) throw new Error(completed.data.error || 'The upload couldn\'t be finished');

        return { fileBase, status: completed.data.status, imageCount: images.length };
    }

    // Send every teletext sample. Resolves to one result per sample: { sample, ok, fileBase?, status?, error? }
    async function sendTeletextSamples(list, turnstileUsed, logged) {
        const failAll = error => list.map(sample => ({ sample, ok: false, error }));

        // One anti-spam check covers the whole list
        const token = await getTurnstileToken(turnstileUsed);
        if (!token) return failAll('The anti-spam check wasn\'t completed.');

        showSubmitStatus('Uploading your teletext samples. Please keep this page open until it finishes.', 'info');

        const session = await postJson('/api/submissions/session', { turnstileToken: token, honeypot: honeypotInput?.value ?? '' });
        if (!session.ok) return failAll(session.data.error || 'The upload couldn\'t be started. Please try again.');

        // Open every ZIP first, so the progress bar knows the total
        const results = [];
        const items = [];

        for (const sample of list) {
            try {
                const teletext = getTeletextService(sample);
                const isWst = teletext.format === 'WST';
                const t34Only = isWst && sample.noJson;

                // A WST JSON is checked, then compressed before it's sent (a session can be hundreds of MB)
                let viewer = { blob: sample.rawFile, compressed: false };
                if (isWst && !t34Only) {
                    await checkPagesJson(sample.rawFile);
                    showSubmitStatus(`Compressing "${sample.rawFile.name}"...`, 'info');
                    viewer = await gzipFile(sample.rawFile);
                }

                // No ZIP (T34 only, or left out for review): no gallery images until one is added during the review
                const zipFile = t34Only || (isWst && sample.jsonType === 'session') ? null : sample.zipFile;
                items.push({
                    sample, teletext,
                    viewerBlob: viewer.blob,
                    viewerCompressed: viewer.compressed,
                    zipFile,
                    images: zipFile ? await findGalleryImages(zipFile) : []
                });
            } catch (error) {
                results.push({ sample, ok: false, error: error.message });
            }
        }

        const sizeOf = item => item.viewerBlob.size + (item.zipFile?.size ?? 0) + item.images.length * ESTIMATED_IMAGE_BYTES;
        showSubmitStatus('Uploading your teletext samples. Please keep this page open until it finishes.', 'info');
        const totalBytes = items.reduce((sum, item) => sum + sizeOf(item), 0) || 1;
        let finishedBytes = 0;

        setProgress(0);

        for (const item of items) {
            const done = { raw: 0, zip: 0, images: 0 };

            const onProgress = (part, value) => {
                done[part] = part === 'images' ? value * ESTIMATED_IMAGE_BYTES : value;
                setProgress(((finishedBytes + done.raw + done.zip + done.images) / totalBytes) * 100);
            };

            try {
                const result = await uploadTeletextSample(item, session.data.batchToken, logged, onProgress);
                results.push({ sample: item.sample, ok: true, ...result });
            } catch (error) {
                results.push({ sample: item.sample, ok: false, error: error.message });
            }

            finishedBytes += sizeOf(item);
            setProgress((finishedBytes / totalBytes) * 100);
        }

        hideProgress();
        return results;
    }

    /* SUBMITTING */

    function finishAttempt() {
        submitBtn.disabled = false;
        submitBtn.textContent = 'Submit Form';
        restoreRequired();
        resetTurnstile();
    }

    // Short description of a sample for result messages
    function describeSample(s) {
        const network = s.network === 'Other' ? s.otherNetwork : s.network;
        return `${network} ${s.service || s.otherService}, ${s.date}`;
    }

    // Build the list shown under the result message
    function buildResultList(lines) {
        const list = document.createElement('ul');
        list.className = 'mb-0 mt-2 text-start';
        lines.forEach(line => {
            const item = document.createElement('li');
            item.textContent = line;
            list.appendChild(item);
        });
        return list;
    }

    // Stop form submission if there are no samples
    form.addEventListener('submit', async (e) => {
        // Sent in the background (below), so the page stays open and can report the result
        e.preventDefault();

        // Display alert if no sample is added to the list
        if (samples.length === 0) {
            restoreRequired();
            alert('Please add at least one sample to the list before submitting.');
            return;
        }

        const problem = checkSampleLimits(samples);
        if (problem) {
            restoreRequired();
            showSubmitStatus(problem, 'warning');
            return;
        }

        submitBtn.disabled = true;
        submitBtn.textContent = 'Submitting…';
        showSubmitStatus('Uploading your submission. Please keep this page open until it finishes.', 'info');

        const formspreeSamples = samples.filter(s => !getTeletextService(s));
        const teletextSamples = samples.filter(s => getTeletextService(s));

        // Signed in: reserve a reference code on the account first. It stays hidden ("uploading")
        // until something is accepted. A failure here never blocks the submission itself
        let logged = null;

        if (account) {
            const result = await window.NatAccount.post('/api/auth/submissions', { samples: samples.map(toLogEntry) });
            logged = result.ok ? result : null;
        }

        // Formspree first (unchanged), then the teletext samples
        let formspreeResult = null;
        if (formspreeSamples.length) {
            formspreeResult = await sendFormspreeSamples(formspreeSamples, logged);
        }

        const teletextResults = teletextSamples.length
            ? await sendTeletextSamples(teletextSamples, Boolean(formspreeResult), logged)
            : [];

        // Samples that didn't make it stay in the list, so they can be sent again
        const failedSamples = [
            ...(formspreeResult && !formspreeResult.ok ? formspreeSamples : []),
            ...teletextResults.filter(r => !r.ok).map(r => r.sample)
        ];
        const sentCount = samples.length - failedSamples.length;

        // Problems, one line per failed part
        const problems = [];
        if (formspreeResult && !formspreeResult.ok) {
            problems.push(`${formspreeSamples.length === 1 ? '1 sample' : `${formspreeSamples.length} samples`} (text/other services): ${failureMessage(formspreeResult)}`);
        }
        teletextResults.filter(r => !r.ok).forEach(r => problems.push(`${describeSample(r.sample)}: ${r.error}`));

        // Nothing was accepted: remove the reserved entry; the list stays filled in to try again
        if (sentCount === 0) {
            if (logged) await window.NatAccount.post('/api/auth/submissions/cancel', { ref: logged.ref });

            showSubmitStatus('Nothing could be sent:', 'danger', buildResultList(problems));
            finishAttempt();
            return;
        }

        // Something was accepted: make it visible on My Submissions
        // (the entry lists every sample in this attempt, including any that failed)
        if (logged) await window.NatAccount.post('/api/auth/submissions/confirm', { ref: logged.ref });

        // What happens next to the teletext samples
        const lines = [];
        const published = teletextResults.filter(r => r.ok && r.status === 'queued');
        const held = teletextResults.filter(r => r.ok && r.status === 'held');

        if (published.length) {
            lines.push(`${published.length === 1 ? '1 teletext sample' : `${published.length} teletext samples`} will appear on the site within a few minutes: ${published.map(r => r.fileBase).join(', ')}`);
        }
        if (held.length) {
            lines.push(`${held.length === 1 ? '1 sample' : `${held.length} samples`} will be reviewed before being added to the site: ${held.map(r => r.fileBase).join(', ')}`);
        }
        if (formspreeResult?.ok) {
            lines.push(`${formspreeSamples.length === 1 ? '1 sample' : `${formspreeSamples.length} samples`} (text/other services) received for review.`);
        }
        if (logged) {
            lines.push(`Your reference code is ${logged.ref}. You can follow it on My Submissions.`);
        }
        problems.forEach(problem => lines.push(`Not sent — ${problem}`));

        const count = sentCount === 1 ? '1 sample' : `${sentCount} samples`;
        showSubmitStatus(
            failedSamples.length
                ? `Your submission (${count}) was received, but ${failedSamples.length} couldn't be sent and ${failedSamples.length === 1 ? 'is' : 'are'} still in the list to try again.`
                : `Your submission (${count}) was received.`,
            failedSamples.length ? 'warning' : 'success',
            buildResultList(lines)
        );

        // Keep only the samples that failed; start fresh if everything was sent
        samples = failedSamples;
        editingIndex = null;
        addBtn.textContent = 'Add to List';
        hiddenFieldsContainer.innerHTML = '';

        if (!failedSamples.length) {
            // The signed-in name stays filled in (its defaultValue is the account name)
            form.reset();
            clearFields();
        }

        renderSummary();
        finishAttempt();
        statusEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });

    initFields(fieldsContainer);
    initAccount();
})