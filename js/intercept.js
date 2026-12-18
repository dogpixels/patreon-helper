/*	
 *	Patreon Helper for Firefox
 * 	draconigen@gmail.com
 */

var streamUrls = [
    '*://*.patreon.com/api/stream*',
    '*://*.patreon.com/api/posts*',
    '*://*.patreon.com/api/launcher/cards*', // home feed; posts/media live in `included`
    '*://*.patreon.com/api/membership_feed/*' // membership feed (/feed/membership), e.g. v2/section_feed; same shape as launcher/cards
];
var identifierRegex = /\/post\/\d*\/(\w*)\/|file\?(h\=\d*\&i\=\w*)/;
var db;
var names = {};
// parallel to names[]: media id -> the title of the post the media belongs to, so media that
// arrive separately in `included` can be filed under their post's folder ("byPost" mode).
var titles = {};

// extracts the creator's vanity slug from any patreon profile/checkout/join url
function extractVanityFromUrl(url) {
    if (!url) return null;
    let m;
    if ((m = /patreon\.com\/checkout\/([^/?#]+)/.exec(url)) !== null) return m[1];
    if ((m = /patreon\.com\/([^/?#]+)\/join\b/.exec(url)) !== null) return m[1];
    if ((m = /patreon\.com\/(?:c|cw)\/([^/?#]+)/.exec(url)) !== null) return m[1];
    return null;
}

// resolves the included entry (e.g. campaign, user) a post points to via relationships
function findIncluded(response, post, type) {
    if (!response.included || !post.relationships ||
        !post.relationships[type] || !post.relationships[type].data) return null;
    let id = post.relationships[type].data.id;
    return response.included.find(i => i.type === type && i.id === id) || null;
}

// extracts the vanity slug from a campaign's canonical profile url, which is a bare
// patreon.com/<slug> with nothing following the slug (anchored to the url's end)
function extractCampaignVanity(campaign) {
    let url = campaign && campaign.attributes && campaign.attributes.url;
    if (!url) return null;
    let m = /patreon\.com\/([^/?#]+)\/?$/.exec(url);
    return m ? m[1] : null;
}

// determines the creator name for a post, preferring the stable vanity slug
function resolveCreatorName(post, response) {
    let campaign = findIncluded(response, post, 'campaign');
    let user = findIncluded(response, post, 'user');

    // prefer the vanity slug: post checkout urls first (always present on the post),
    // then the linked campaign's canonical profile url (only present when sideloaded)
    let vanity = extractVanityFromUrl(post.attributes && post.attributes.upgrade_url)
        || extractVanityFromUrl(post.attributes && post.attributes.pledge_url)
        || extractCampaignVanity(campaign);
    if (vanity) return vanity;

    // fall back to a display name if no vanity slug is available anywhere — still
    // better than unknown (campaign name preferred, then the post author's user)
    if (campaign && campaign.attributes && campaign.attributes.name) return campaign.attributes.name;
    if (user && user.attributes && user.attributes.full_name) return user.attributes.full_name;

    // last resort: the creator detected from the page url, else unknown
    return pageCreator ? pageCreator : unknownCreator;
}

function interceptStreamResponse(details) {
    console.info(`intercepting api request id '${details.requestId}'`);

    let filter = browser.webRequest.filterResponseData(details.requestId);
    let responseStr = "";

    // one decoder instance for the whole response so multi-byte characters that
    // straddle a chunk boundary are reassembled across ondata calls ({stream: true})
    let decoder = new TextDecoder("utf-8");

    filter.ondata = event => {
        let str = decoder.decode(event.data, {stream: true});

        console.info(`writing '${str.length}' bytes to response body for request id '${details.requestId}'`);

        responseStr += str;

        // pass the original bytes through unchanged
        filter.write(event.data);
    }

    // close filter when all data is received
    filter.onstop = () => {
        filter.disconnect();
        // flush any trailing partial character
        responseStr += decoder.decode();
        decodeStreamResponse(details.requestId, responseStr);
    }
}

function decodeStreamResponse(requestId, responseStr) {
    let response;
    try {
        response = JSON.parse(responseStr);
    }
    catch {
        console.error(`failed to parse response requestId '${requestId}', responseStr:`, responseStr);
        return;
    }
    console.log(`response '${requestId}' parsed successfully`);
    extractDownloadInfo(response);
}

// gathers every post object from a JSON:API response, whether it sits in `data`
// (creator posts pages) or in `included` (home feed launcher/cards). `data` may be an
// array or, for a single-post payload, a lone object — both are normalized. de-duped by id.
function collectPosts(response) {
    let posts = [];
    let seen = {};
    let consider = obj => {
        if (obj && obj.type === "post" && obj.hasOwnProperty('attributes') && !seen[obj.id]) {
            seen[obj.id] = true;
            posts.push(obj);
        }
    };
    if (response.hasOwnProperty('data'))
        (Array.isArray(response.data) ? response.data : [response.data]).forEach(consider);
    if (Array.isArray(response.included))
        response.included.forEach(consider);
    return posts;
}

// maps every media id referenced by a post relationship (images, audio, attachments,
// attachments_media) to the creator name, so secondary media that arrives separately in
// `included` can be attributed to the right creator. relationship `data` is either an array
// of references or a single reference object; both are handled.
function mapRelationshipToCreator(relationships, key, name, title) {
    let rel = relationships[key];
    if (!rel || !rel.data) return;

    let refs = rel.data;
    console.log(`'${key}' found in response post relationships:`, refs);

    if (Array.isArray(refs)) {
        refs.forEach(ref => {
            names[ref.id] = name;
            titles[ref.id] = title;
        });
    } else if (refs.hasOwnProperty('id')) {
        names[refs.id] = name;
        titles[refs.id] = title;
    } else {
        console.error(`could not handle '${key}' in response post relationship; data:`, refs);
    }
}

// extracts a post's primary media (post_file) and any media links in its text, and records
// the creator name for each of the post's media ids in names[], so secondary media that
// arrive separately in `included` can be attributed to the right creator.
function processPost(data, response) {
    // resolve the creator name for every post up front, so secondary media can
    // still be attributed even when the post carries no downloadable post_file
    // (e.g. collection feeds, where post_file lacks a 'name' and the real images
    // arrive separately via the 'included' array, looked up through names[])
    let name = resolveCreatorName(data, response);
    console.log(`resolved creator name: `, name);

    // the post title travels alongside the creator name: filed into titles[] wherever names[]
    // is set, so standalone media in `included` can be attributed to their post folder below.
    let title = data.attributes && data.attributes.title;

    if (
        data.attributes.hasOwnProperty('post_file') &&
        data.attributes.post_file && // might be null
        data.attributes.post_file.hasOwnProperty('name') &&
        data.attributes.post_file.hasOwnProperty('url')
    ) {
        console.log(`'post_file' found in post`);

        console.log("found media on post:", {
            name: name,
            file: data.attributes.post_file.name,
            url: data.attributes.post_file.url
        });

        // 07/2020 "Nikofix" for Patreon's odd fetish to slap some wrong file name onto the first url on a post with multiple images
        if (
            data.attributes.hasOwnProperty('post_metadata') &&
            data.attributes.post_metadata && // might be null
            data.attributes.post_metadata.hasOwnProperty('image_order') &&
            data.attributes.post_metadata.image_order.length > 1
        ) {
            console.warn(`the aforementioned media on post has been identified affected by 07/2020 Nikofix and has been skipped`);
        }
        else {
            addToDownloads(name, baseName(data.attributes.post_file.name), data.attributes.post_file.url, objectIdentifier("media", data.attributes.post_file.media_id), title);
        }
    }

    /* search post text for media links */
    if (data.attributes.hasOwnProperty('content') && data.attributes.content != null) {
        console.log(`'content' found in post response; searching for media links; data.attributes.content:`, data.attributes.content);
        findMediaUrls(data.attributes.content).forEach(url => {
            console.info(`url found in post content, url:`, url);
            let file = url.split('/').pop().split('#')[0].split('?')[0];
            addToDownloads(name, file, url, undefined, title);
        });
    }

    // note content creator name for secondary media (post has multiple media)
    if (
        data.attributes.hasOwnProperty('post_metadata') &&
        data.attributes.post_metadata &&
        data.attributes.post_metadata.hasOwnProperty('image_order') &&
        data.attributes.post_metadata.image_order
    ) {
        console.log(`'post_metadata' found in response; image_order:`, data.attributes.post_metadata.image_order);
        data.attributes.post_metadata.image_order.forEach(id => {
            names[id] = name;
            titles[id] = title;
        });
    }

    // note content creator name for media referenced via relationships. 'attachments_media' is
    // the newer relationship used by the home feed / single posts for attached files (e.g. PDFs);
    // without it they would fall back to unknownCreator in the 'included' media branch below.
    if (data.hasOwnProperty('relationships') && data.relationships) {
        ['images', 'audio', 'attachments', 'attachments_media'].forEach(key => {
            mapRelationshipToCreator(data.relationships, key, name, title);
        });
    }
}

// converts camelCase keys (recursively) to the snake_case the JSON:API responses use
function snakeKeys(o) {
    if (Array.isArray(o)) return o.map(snakeKeys);
    if (o && typeof o === 'object') {
        let out = {};
        Object.keys(o).forEach(k => out[k.replace(/[A-Z]/g, c => '_' + c.toLowerCase())] = snakeKeys(o[k]));
        return out;
    }
    return o;
}

// the first page of the membership feed (/feed/membership) is not fetched but embedded in the
// page as Next.js flight data, as nested camelCase items (items[].cardPost.post.images[] ...),
// while further pages arrive from /api/membership_feed/ as JSON:API. this rebuilds a JSON:API-style
// envelope ({data: posts, included: campaigns + media}) from the embedded items, so they run
// through the very same extractDownloadInfo() as every intercepted response.
function feedItemsToEnvelope(items) {
    let data = [];
    let included = [];
    let seen = {};
    let include = obj => {
        let key = obj.type + ":" + obj.id;
        if (!seen[key]) { seen[key] = true; included.push(obj); }
    };

    (items || []).forEach(item => {
        let card = item && (item.cardPost || item.cardQuickPost);
        let post = card && card.post;
        if (!post || !post.id) return;

        let relationships = {};

        if (post.campaign && post.campaign.id) {
            relationships.campaign = { data: { id: post.campaign.id, type: "campaign" } };
            include({ type: "campaign", id: post.campaign.id, attributes: {
                name: post.campaign.name, url: post.campaign.url, vanity: post.campaign.vanity } });
        }

        // media objects carry downloadUrl/fileName directly; 'images' is an array, 'audio' a single object
        let toMedia = m => {
            include({ type: "media", id: m.id, attributes: snakeKeys(
                Object.fromEntries(Object.entries(m).filter(([k]) => k !== "id" && k !== "type"))) });
            return { id: m.id, type: "media" };
        };
        if (Array.isArray(post.images))
            relationships.images = { data: post.images.filter(m => m && m.id).map(toMedia) };
        if (post.audio && post.audio.id)
            relationships.audio = { data: toMedia(post.audio) };

        // everything that is not a relationship/sideloaded object becomes a plain post attribute
        let skip = ["campaign", "user", "images", "video", "audio", "audioPreview", "primaryImage",
                    "accessRules", "authors", "quickPost", "poll", "drop"];
        let attributes = snakeKeys(Object.fromEntries(
            Object.entries(post).filter(([k]) => k !== "id" && k !== "type" && !skip.includes(k))));

        data.push({ type: "post", id: post.id, attributes, relationships });
    });

    return { data, included };
}

function extractDownloadInfo(response) {
    console.info(`scanning response:`, response);

    /* posts live in `data` on creator pages, but in `included` on the home feed
       (launcher/cards, where `data` only holds launcher-card wrappers). process every
       post first so names[] (media id -> creator) is populated before the standalone
       media entries in `included` are read below. */
    collectPosts(response).forEach(post => processPost(post, response));

    /* search stream (home feed) for media */
    if (response.hasOwnProperty('included')) {
        console.info(`'included' found in response`);
        response.included.forEach(incl => {
            if (
                incl.type == "user" && 
                incl.hasOwnProperty('id') && 
                incl.hasOwnProperty('attributes') && 
                incl.attributes.hasOwnProperty('full_name')
            ) {
                console.info(`found user; id: '${incl.id}', full_name: ${incl.attributes.full_name}`);
                names[incl.id] = incl.attributes.full_name;
            }
    
            // /api/stream
            if (
                incl.type == "media" &&
                incl.hasOwnProperty('attributes') &&
                incl.attributes.download_url != null && // null for streaming (e.g. Mux/.m3u8) media, which can't be downloaded directly
                incl.attributes.hasOwnProperty('file_name')
            ) {
                let name = pageCreator? pageCreator : unknownCreator;

                if (incl.hasOwnProperty('id') && names.hasOwnProperty(incl.id))
                    name = names[incl.id];
    
                console.log("found media on stream:", {
                    name: name,
                    file: incl.attributes.file_name,
                    url: incl.attributes.download_url
                });

                // patreon nulls attributes.file_name for some media (since ~03/2020). we still have a
                // stable media id, so name the file after it (<id>.<ext>) and treat it like any other
                // download. the extension is taken from the url, since the original name is unknown.
                if (incl.attributes.file_name == null) {
                    incl.attributes.file_name = incl.id + "." + (fileExtensionOf(incl.attributes.download_url) || "jpg");
                    console.warn(`file_name was null, replaced it by '${incl.attributes.file_name}'`);
                }

                addToDownloads(name, baseName(incl.attributes.file_name), incl.attributes.download_url, objectIdentifier("media", incl.id), titles[incl.id]);
            }

            // attachments
            if (
                incl.type == "attachment" &&
                incl.hasOwnProperty('attributes') &&
                incl.attributes.hasOwnProperty('name') &&
                incl.attributes.hasOwnProperty('url')
            ) {
                let name = pageCreator? pageCreator : unknownCreator;

                if (incl.hasOwnProperty('id') && names.hasOwnProperty(incl.id))
                    name = names[incl.id];

                console.log("found attachment:", {
                    name: name,
                    file: incl.attributes.name,
                    url: incl.attributes.url
                });

                addToDownloads(name, baseName(incl.attributes.name), incl.attributes.url, objectIdentifier("attachment", incl.id), titles[incl.id]);
            }
        });
    }
}

function findMediaUrls(text) {
    let ret = [];
    let regex = /href=\"([^"]+)\"/gi;

    for (let match of text.matchAll(regex)) {
        // match[1] is the captured href; match[0] is the whole href="..." string
        let url = match[1];

        // strip fragment/query before reading the extension (same as the caller does)
        let extMatch = url.split('#')[0].split('?')[0].match(/\.([^\s\.\/]+)$/i);
        if (extMatch === null)
            continue;

        if (mediaExtensions.includes(extMatch[1].toLowerCase()))
            ret.push(url);
    }

    console.log("extracted media links from text:", ret);

    return ret;
}

async function addToDownloads(creator, fileName, url, identifier, title) {
    registerCreator(creator);

    // build the on-disk path here so callers only pass the bare file name (and don't
    // have to repeat creator/url for buildDownloadPath on top of passing them to us).
    // title is only consumed in "byPost" storage mode; ignored otherwise.
    let filename = buildDownloadPath(creator, fileName, url, title);

    console.info(`Queueing: creator: "${creator}", filename: "${filename}", url: "${url}"`);

    // Mux-hosted video (stream.mux.com / image.mux.com) uses player-only signed tokens; a direct
    // fetch returns {"error":...,"type":"not_authorized"}. these can't be downloaded as a plain file,
    // and since the host isn't patreonusercontent.com they'd otherwise be opened in a useless tab.
    if (url && url.includes('mux.com')) {
        console.info(`Mux URL is not directly downloadable; queueing skipped; url: '${url}'`);
        return;
    }

    // greedy: skip only creators the user explicitly disabled
    if (collectionMode === "greedy" && knownCreators[creator] === false) {
        console.info(`Collection mode greedy, but creator "${creator}" is disabled; queueing skipped.`);
        return;
    }

    // selective: skip everyone not explicitly enabled via the popup
    if (collectionMode === "selective" && knownCreators[creator] !== true) {
        console.info(`Collection mode selective, creator "${creator}" not enabled; queueing skipped.`);
        return;
    }

    // "Download File Types" filter: skip groups the user disabled in the options page
    if (!isMediaTypeEnabled(filename, url)) {
        console.info(`media type "${getMediaType(filename, url)}" is disabled; queueing skipped for filename: '${filename}'`);
        return;
    }

    if (!db) {
        console.warn(`database not ready, skipping; filename: '${filename}', url: '${url}'`);
        return;
    }

    // prefer a stable Patreon object id (media/attachment) as the dedup key when the caller
    // provides one; only external links scraped from post text fall back to parsing the url.
    if (!identifier)
        identifier = determineFileIdentifier(filename, url);

    let store = db.transaction("downloads", "readwrite").objectStore("downloads");
    let getRequest = store.index("identifier").get(IDBKeyRange.only(identifier));

    getRequest.onsuccess = () => {
        let record = getRequest.result;

        if (!record) {
            console.info(`adding to database; identifier: '${identifier}', filename: '${filename}', url: '${url}'`);
            let op = store.add({ identifier, filename, url, state: 0 });
            op.onsuccess = () => downloadNext();
            op.onerror = () => {
                console.error(`error adding to database; identifier: '${identifier}', filename: '${filename}', url: '${url}'`);
            };
        } else if (record.state === 3 && record.url !== url) {
            // previously failed, but Patreon provided a fresh url — update and retry
            console.info(`previously failed, fresh url detected — resetting; identifier: '${identifier}'`);
            record.url = url;
            record.state = 0;
            let op = store.put(record);
            op.onsuccess = () => downloadNext();
        } else {
            // already known (pending, in-progress, done, or failed with same url) — skip
            console.warn(`skipped; already in database; identifier: '${identifier}', state: ${record.state}`);
        }
    };
}

function determineFileIdentifier(filename, url) {
    let matches = identifierRegex.exec(url);

    // case 1: probably an external url - use url to identify
    if (matches === null) {
        console.warn("identifier search: probably external url; whole url will be used as identifier:", url);
        return url;
    }

    // case 2: file hosted on patreonusercontent.com
    if (typeof matches[1] !== 'undefined') {
        console.info("identifier search: determined '" + matches[1] + "' (case patreonusercontent.com) for url", url);
        return matches[1];
    }

    // case 3: file hosted on patreon.com
    if (typeof matches[2] !== 'undefined') {
        console.info("identifier search: determined '" + matches[2] + "' (case patreon.com) for url", url);
        return matches[2];
    }

    // that should not occur
    console.error("identifier search: unhandled matches, filename will be used; matches:", matches);
    return filename;
}

// builds a stable dedup identifier from a Patreon object id (e.g. "media-672366612"),
// or undefined when no id is available (then the caller falls back to the url).
function objectIdentifier(type, id) {
    return id != null ? type + "-" + id : undefined;
}

browser.webRequest.onBeforeRequest.addListener(
    interceptStreamResponse, 
    {urls: streamUrls}, 
    ["blocking"]
)