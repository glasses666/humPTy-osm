// The engine's methods with a fake network: Overpass failover and error
// messages, and the changeset upload sequence.
import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"
import { describeDownloadError } from "../static/js/core/text.js"
import { CHANGESET_ID_PLACEHOLDER, OSM_MULTI_FETCH_CONCURRENCY } from "../static/js/engine/config.js"
import { createEngine, makeComment } from "../static/js/engine/engine.js"
import { makeRequest } from "../static/js/engine/net.js"
import { gatherLimited } from "../static/js/engine/openstreetmap.js"
import { Overpass } from "../static/js/engine/overpass.js"
import { getRouteType } from "../static/js/engine/tags.js"
import { calcInput } from "./support/calcInput.mjs"
import { PLATFORM, POSTPASS_URL, ROAD, ROUTE_TAGS, SOURCES, at, makeWorld, memberList } from "./support/world.mjs"

const OSM = "https://api.openstreetmap.org/api"

const RELATION_JSON = JSON.stringify({
    elements: [
        {
            type: "relation",
            id: 1,
            version: 3,
            members: [{ type: "way", ref: 10, role: "" }],
            tags: { type: "route", route: "bus", "public_transport:version": "2", name: "Bus 1", ref: "1" },
        },
    ],
})
const RELATION_XML =
    '<osm version="0.6"><relation id="1" version="3" changeset="5" timestamp="2026-01-01T00:00:00Z" user="u" uid="7">' +
    '<member type="way" ref="10" role=""/><tag k="type" v="route"/></relation></osm>'
const ROUTE = {
    ways: [],
    latLngs: [],
    busStops: [],
    tags: { name: "Bus 1", ref: "1" },
    extraWaysToUpdate: [],
    members: [
        { id: "10", type: "way", role: "" },
        { id: "11", type: "way", role: "" },
    ],
    warnings: [],
}

let requests
let overpassStatus
let relationStatus
let engine

const transport = async (method, url, body, headers) => {
    requests.push({ method, url, body, headers })

    if (url.startsWith(OSM)) {
        const path = url.slice(OSM.length)
        if (path.startsWith("/0.6/relations.json")) return relationStatus === 200 ? { status: 200, text: RELATION_JSON } : { status: relationStatus, text: "" }
        if (path.startsWith("/0.6/relations")) return { status: 200, text: RELATION_XML }
        if (path === "/0.6/user/details.json") {
            if (headers.Authorization !== "Bearer good-token") return { status: 401, text: "Unauthorized" }
            return { status: 200, text: JSON.stringify({ user: { display_name: "u", changesets: { count: 41 } } }) }
        }
        if (path === "/0.6/changeset/create") return { status: 200, text: "123" }
        if (path === "/0.6/changeset/123/upload") return { status: 200, text: "<diffResult/>" }
        if (path === "/0.6/changeset/123/close") return { status: 200, text: "" }
        return { status: 404, text: "Not found" }
    }

    const status = overpassStatus[url] ?? 200
    if (status === "unreachable") throw new TypeError(`cannot connect to ${url}`)
    if (status === "timeout") throw new DOMException("The operation timed out.", "TimeoutError")
    if (status === "remark") return { status: 200, text: JSON.stringify({ elements: [], remark: "runtime error: Query timed out" }) }
    if (status === "not json") return { status: 200, text: "<html>busy</html>" }
    if (status !== 200) return { status, text: "error page" }
    // the relations of split ways, or nothing
    const elements = new URLSearchParams(body).get("data").includes("rel(bw)") ? PARENT_ELEMENTS : []
    return { status: 200, text: JSON.stringify({ osm3s: { timestamp_osm_base: "2026-01-01T00:00:00Z" }, elements }) }
}

// way 30, split, is in a relation of a type this editor does not update: a
// warning when the relations are found, none when they are taken to be none
const PARENT_ELEMENTS = [
    { type: "relation", id: 70, version: 1, members: [{ type: "way", ref: 30, role: "" }], tags: { type: "site" } },
    { type: "way", id: 30, nodes: [1, 2, 3] },
]

const overpassRequests = () => requests.filter((r) => r.body?.startsWith("data=")).map((r) => r.url)

beforeEach(async () => {
    requests = []
    overpassStatus = {}
    relationStatus = 200
    engine = createEngine({ transport })
    await engine.call("configure", { overpassUrls: ["https://a.example/api", "https://b.example/api"], website: "W" })
})

test("configure reports the settings in use", async () => {
    const result = await engine.call("configure", { overpassUrls: [" https://a.example/api ", ""] })
    assert.equal(result.overpassEndpoints, 1)
    assert.equal(result.dataSource, "Overpass")
    assert.match(result.createdBy, /^HumPTy-osm \d/)
    // none configured: the default endpoint
    assert.equal((await engine.call("configure", {})).overpassEndpoints, 1)
})

test("Overpass uses the first endpoint when it is healthy", async () => {
    const result = await engine.dispatch("query", { relationId: 1 })
    // an empty relation is the fake server's (valid) answer
    assert.deepEqual(result, { ok: false, error: { status: 400, detail: "Relation is empty, which is not supported" } })
    assert.deepEqual(overpassRequests(), ["https://a.example/api"])
})

test("Overpass falls back to the next endpoint", async () => {
    for (const failure of [429, 502, 504, "unreachable", "remark", "not json"]) {
        requests = []
        engine.clearCaches()
        overpassStatus = { "https://a.example/api": failure }
        const result = await engine.dispatch("query", { relationId: 1 })
        assert.equal(result.error.status, 400, String(failure))
        assert.deepEqual(overpassRequests(), ["https://a.example/api", "https://b.example/api"], String(failure))
    }
})

// A route that splits way 30 into 30_1_2 (used) and 30_2_2 (left over).
const SPLITTING_ROUTE = {
    ways: [{ way: { id: "30_1_2", nodes: [1, 2] } }],
    members: [{ id: "30_1_2" }],
    extraWaysToUpdate: [{ id: "30_2_2", nodes: [2, 3] }],
}

// https://github.com/watmildon/humPTy-osm/issues/33
test("the relations of split ways: a failed answer is not taken for none", async () => {
    for (const failure of [429, 502, 504, "unreachable", "remark", "not json"]) {
        requests = []
        engine.clearCaches()
        overpassStatus = { "https://a.example/api": failure }
        const result = await engine.dispatch("check_split_relations", { relationId: 1, route: SPLITTING_ROUTE })
        assert.deepEqual(result.result?.warnings.map((w) => w.code), ["relation_not_updated"], String(failure))
        assert.deepEqual(overpassRequests(), ["https://a.example/api", "https://b.example/api"], String(failure))
    }

    // both fail: an error, and nothing is kept, so the next try asks again
    engine.clearCaches()
    for (const failure of ["remark", "not json"]) {
        overpassStatus = { "https://a.example/api": failure, "https://b.example/api": failure }
        const result = await engine.dispatch("check_split_relations", { relationId: 1, route: SPLITTING_ROUTE })
        assert.equal(result.ok, false, String(failure))
        assert.equal(result.error.status, failure === "remark" ? 504 : 502, String(failure))
    }
    requests = []
    overpassStatus = {}
    const result = await engine.dispatch("check_split_relations", { relationId: 1, route: SPLITTING_ROUTE })
    assert.deepEqual(result.result?.warnings.map((w) => w.code), ["relation_not_updated"])
    assert.deepEqual(overpassRequests(), ["https://a.example/api"])
})

// https://github.com/watmildon/humPTy-osm/issues/49
test("Overpass falls back whatever the first endpoint answers", async () => {
    for (const failure of [400, 401, 403, 404, 405, 410, 413, 501, 302]) {
        requests = []
        engine.clearCaches()
        overpassStatus = { "https://a.example/api": failure }
        const result = await engine.dispatch("query", { relationId: 1 })
        assert.equal(result.error.detail, "Relation is empty, which is not supported", String(failure))
        assert.deepEqual(overpassRequests(), ["https://a.example/api", "https://b.example/api"], String(failure))
    }
})

test("when every endpoint fails, the error is the one that may pass, and says what each did", async () => {
    const cases = [
        // [first, second, status, code]
        [429, 403, 429, "overpass_rate_limited"],
        [403, 429, 429, "overpass_rate_limited"],
        [504, "unreachable", 504, "overpass_unavailable"],
        [404, "unreachable", 0, "overpass_unreachable"],
        ["unreachable", 403, 403, "overpass_unavailable"],
    ]
    const words = (failure) => (failure === "unreachable" ? "could not be reached" : `status ${failure}`)
    for (const [first, second, status, code] of cases) {
        engine.clearCaches()
        overpassStatus = { "https://a.example/api": first, "https://b.example/api": second }
        const { error } = await engine.dispatch("query", { relationId: 1 })
        assert.equal(error.status, status, `${first}, ${second}`)
        assert.equal(error.code, code, `${first}, ${second}`)
        assert.ok(error.detail.endsWith(` Tried 2 endpoints: 1. ${words(first)}, 2. ${words(second)}.`), error.detail)
        assert.ok(!error.detail.includes("example"), error.detail)
    }

    // with one endpoint there is nothing to list
    await engine.call("configure", { overpassUrls: ["https://a.example/api"] })
    const { error } = await engine.dispatch("query", { relationId: 1 })
    assert.ok(!error.detail.includes("Tried"), error.detail)
})

test("when every endpoint fails, each reason has its own words, and 408 is a server that is busy", async () => {
    const WORDS = { timeout: "no answer in time", remark: "the query ran out of time or memory", "not json": "not an Overpass answer" }
    const words = (failure) => WORDS[failure] ?? `status ${failure}`
    const cases = [
        // [first, second, status, code]
        ["timeout", 403, 403, "overpass_unavailable"],
        [403, "timeout", 0, "overpass_unreachable"],
        ["remark", 403, 504, "overpass_unavailable"],
        ["not json", 404, 502, "overpass_unavailable"],
        ["remark", "not json", 502, "overpass_unavailable"],
        [408, 404, 408, "overpass_unavailable"],
        [404, 408, 408, "overpass_unavailable"],
    ]
    for (const [first, second, status, code] of cases) {
        engine.clearCaches()
        overpassStatus = { "https://a.example/api": first, "https://b.example/api": second }
        const { error } = await engine.dispatch("query", { relationId: 1 })
        assert.equal(error.status, status, `${first}, ${second}`)
        assert.equal(error.code, code, `${first}, ${second}`)
        assert.ok(error.detail.endsWith(` Tried 2 endpoints: 1. ${words(first)}, 2. ${words(second)}.`), error.detail)
    }
})

test("with one endpoint, the error gives the reason worked out for the failure", async () => {
    await engine.call("configure", { overpassUrls: ["https://a.example/api"] })
    const cases = [
        ["remark", 504, "The Overpass server is overloaded or unavailable (504): the query ran out of time or memory."],
        ["not json", 502, "The Overpass server is overloaded or unavailable (502): not an Overpass answer."],
    ]
    for (const [failure, status, text] of cases) {
        overpassStatus = { "https://a.example/api": failure }
        const { error } = await engine.dispatch("query", { relationId: 1 })
        assert.deepEqual(error, { status, detail: `${text} Try again later.`, code: "overpass_unavailable" })
        // and in the download bar, which leaves out the advice to try again
        assert.equal(describeDownloadError(error), `${text} You can also set a different Overpass endpoint in Settings.`)
    }
})

test("an answer that is not from Overpass counts as a failure", async () => {
    for (const text of ["null", "[]", "{}", '{"error":"blocked"}']) {
        const asked = []
        const overpass = new Overpass(
            makeRequest(async (method, url) => {
                asked.push(url)
                return { status: 200, text: url === "https://a.example" ? text : '{"elements":[]}' }
            }),
        )
        overpass.setUrls(["https://a.example", "https://b.example"])
        assert.deepEqual(await overpass._post("q", 1), { elements: [] }, text)
        assert.equal(asked.length, 2, text)
    }
})

test("an endpoint that failed lately is tried last, and first again later", async () => {
    let asked = []
    let broken = ["https://a.example"]
    const overpass = new Overpass(
        makeRequest(async (method, url) => {
            asked.push(url.at(8))
            return broken.includes(url) ? { status: 403, text: "" } : { status: 200, text: '{"elements":[]}' }
        }),
    )
    let now = 1000
    overpass.now = () => now
    overpass.setUrls(["https://a.example", "https://b.example", "https://c.example"])
    const order = async () => {
        asked = []
        await overpass._post("q", 1).catch(() => {})
        return asked.join("")
    }

    assert.equal(await order(), "ab")
    assert.equal(await order(), "b")
    // it is still there when the others fail
    broken = ["https://b.example", "https://c.example"]
    assert.equal(await order(), "bca")
    // and answered, so it is the first again
    assert.equal(await order(), "a")

    // all fail: each is still asked, in the configured order
    broken = ["https://a.example", "https://b.example", "https://c.example"]
    assert.equal(await order(), "abc")
    assert.equal(await order(), "abc")

    // after a while, or once the caches are emptied, it gets a new chance
    broken = ["https://a.example"]
    assert.equal(await order(), "ab")
    now += 299
    assert.equal(await order(), "b")
    now += 2
    assert.equal(await order(), "ab")
    overpass.clearCaches()
    assert.equal(await order(), "ab")
})

test("Overpass errors are explained without URLs", async () => {
    const cases = [
        [429, "rate limiting", 429],
        [504, "overloaded or unavailable", 504],
        ["unreachable", "Could not reach Overpass", 0],
        [400, "rejected the request (400)", 400],
    ]
    for (const [failure, expected, status] of cases) {
        engine.clearCaches()
        overpassStatus = { "https://a.example/api": failure, "https://b.example/api": failure }
        const { error } = await engine.dispatch("query", { relationId: 1 })
        assert.ok(error.detail.includes(expected), error.detail)
        assert.ok(!error.detail.includes("example"), error.detail)
        assert.equal(error.status, status)
    }
})

test("the Overpass query is sent as a form field", async () => {
    await engine.dispatch("query", { relationId: 1 })
    const request = requests.find((r) => r.body?.startsWith("data="))
    assert.equal(new URLSearchParams(request.body).get("data"), "[out:json][timeout:60];rel(1);way(r);out ids bb qt;")
    assert.ok(request.headers["Content-Type"].startsWith("application/x-www-form-urlencoded"))
})

test("an invalid Overpass URL is rejected", async () => {
    const result = await engine.dispatch("configure", { overpassUrls: ["ftp://a.example/api"] })
    assert.equal(result.error.status, 400)
})

test("relations that cannot be edited are refused", async () => {
    relationStatus = 404
    assert.deepEqual((await engine.dispatch("query", { relationId: 1 })).error, { status: 404, detail: "Relation not found" })
    engine.clearCaches()
    relationStatus = 410
    assert.equal((await engine.dispatch("query", { relationId: 1 })).error.status, 410)

    assert.equal(getRouteType({ type: "route", route: "bus", "public_transport:version": "2" }), "bus")
    assert.equal(getRouteType({ type: "route", route: "trolleybus", "public_transport:version": "2" }), "bus")
    assert.equal(getRouteType({ type: "disused:route", "disused:route": "tram", "public_transport:version": "2" }), "tram")
    assert.equal(getRouteType({ type: "route", route: "bus" }), null)
    assert.equal(getRouteType({ type: "route", route: "ferry", "public_transport:version": "2" }), null)
    assert.equal(getRouteType({ type: "multipolygon", "public_transport:version": "2" }), null)
})

test("unknown methods and broken requests are reported, not thrown", async () => {
    assert.equal((await engine.dispatch("nope", {})).error.status, 500)
    const result = await engine.dispatch("calc_route", { relationId: 1, startWay: "1", stopWay: "1", ways: {}, busStops: [], tags: {} })
    assert.deepEqual(result.error, { status: 400, detail: "Start way not in ways" })
})

test("download of the change", async () => {
    const osc = await engine.call("download_osm_change", { relationId: 1, route: ROUTE, tags: ROUTE.tags })
    assert.ok(osc.includes('<relation id="1" version="3">'), osc)
    assert.equal(osc.match(/<member /g).length, 2)
    assert.ok(osc.indexOf("<member ") < osc.indexOf("<tag "))
    assert.ok(!osc.includes("changeset="))
    assert.ok(!osc.includes("timestamp="))
    assert.ok(!osc.includes("user="))

    // a second download gives the same document (nothing cached was changed)
    assert.equal(await engine.call("download_osm_change", { relationId: 1, route: ROUTE, tags: ROUTE.tags }), osc)
})

test("upload requires a login", async () => {
    const result = await engine.dispatch("upload_osm", { relationId: 1, route: ROUTE, tags: ROUTE.tags })
    assert.equal(result.error.status, 401)
    assert.ok(!requests.some((r) => r.method === "PUT"))
})

test("upload with a rejected token", async () => {
    const result = await engine.dispatch("upload_osm", { relationId: 1, route: ROUTE, tags: ROUTE.tags, accessToken: "bad" })
    assert.equal(result.error.status, 401)
    assert.ok(!requests.some((r) => r.method === "PUT"))
})

test("upload sequence", async () => {
    const result = await engine.call("upload_osm", { relationId: 1, route: ROUTE, tags: ROUTE.tags, accessToken: "good-token" })
    assert.deepEqual(result, { ok: true, error_code: null, error_message: null, changeset_id: 123 })

    const writes = requests.filter((r) => r.method !== "GET")
    assert.deepEqual(
        writes.map((r) => [r.method, r.url.slice(OSM.length)]),
        [
            ["PUT", "/0.6/changeset/create"],
            ["POST", "/0.6/changeset/123/upload"],
            ["PUT", "/0.6/changeset/123/close"],
        ],
    )
    for (const write of writes) assert.equal(write.headers.Authorization, "Bearer good-token")
    // reading the relation and the ways does not need the token
    assert.ok(requests.filter((r) => r.url.includes("/0.6/relations")).every((r) => !r.headers.Authorization))

    const changeset = writes[0].body
    assert.ok(changeset.includes('k="comment" v="Updated route: Bus 1, #1"'), changeset)
    assert.ok(changeset.includes('k="created_by" v="HumPTy-osm '))
    assert.ok(changeset.includes('k="changesets_count" v="42"'))
    assert.ok(changeset.includes('k="host" v="W"'))

    const upload = writes[1].body
    assert.ok(upload.includes('<relation id="1" version="3" changeset="123">'), upload)
    assert.ok(!upload.includes(CHANGESET_ID_PLACEHOLDER))
    assert.ok(!upload.includes("\n\t"))
})

test("a failed upload still closes the changeset", async () => {
    const failing = createEngine({
        transport: async (method, url, body, headers) => {
            if (url.endsWith("/0.6/changeset/123/upload")) {
                requests.push({ method, url, body, headers })
                return { status: 409, text: "Version mismatch" }
            }
            return transport(method, url, body, headers)
        },
    })
    const result = await failing.call("upload_osm", { relationId: 1, route: ROUTE, tags: ROUTE.tags, accessToken: "good-token" })
    assert.deepEqual(result, { ok: false, error_code: 409, error_message: "Version mismatch", changeset_id: 123 })
    assert.ok(requests.some((r) => r.url.endsWith("/0.6/changeset/123/close")))
})

// An engine whose fake OpenStreetMap answers the given paths its own way:
// path -> () => answer (or throws, as a request that gets no answer)
const engineWith = (overrides) =>
    createEngine({
        transport: async (method, url, body, headers) => {
            const override = url.startsWith(OSM) ? overrides[url.slice(OSM.length)] : undefined
            if (!override) return transport(method, url, body, headers)
            requests.push({ method, url, body, headers })
            return override()
        },
    })

const UPLOAD = { relationId: 1, route: ROUTE, tags: ROUTE.tags, accessToken: "good-token" }
const SUCCEEDED = { ok: true, error_code: null, error_message: null, changeset_id: 123 }
const timeout = () => {
    throw new DOMException("The operation timed out.", "TimeoutError")
}
const changeset = (count) => () => ({ status: 200, text: JSON.stringify({ changeset: { id: 123, open: false, changes_count: count } }) })
const paths = () => requests.filter((r) => r.url.startsWith(`${OSM}/0.6/changeset/`)).map((r) => [r.method, r.url.slice(OSM.length)])

test("an upload that went in is a success, though the changeset cannot be closed", async () => {
    for (const close of [() => ({ status: 503, text: "Service Unavailable" }), timeout]) {
        const result = await engineWith({ "/0.6/changeset/123/close": close }).call("upload_osm", UPLOAD)
        assert.deepEqual(result, { ...SUCCEEDED, changeset_left_open: true })
    }
})

test("a failed upload whose changeset cannot be closed says so", async () => {
    const failing = engineWith({
        "/0.6/changeset/123/upload": () => ({ status: 409, text: "Version mismatch" }),
        "/0.6/changeset/123/close": () => ({ status: 503, text: "" }),
    })
    const result = await failing.call("upload_osm", UPLOAD)
    assert.deepEqual(result, { ok: false, error_code: 409, error_message: "Version mismatch", changeset_id: 123, changeset_left_open: true })
})

test("an upload that gets no answer closes the changeset, and asks it whether the change went in", async () => {
    const result = await engineWith({ "/0.6/changeset/123/upload": timeout, "/0.6/changeset/123.json": changeset(3) }).call("upload_osm", UPLOAD)
    assert.deepEqual(result, SUCCEEDED)
    assert.deepEqual(paths(), [
        ["PUT", "/0.6/changeset/create"],
        ["POST", "/0.6/changeset/123/upload"],
        ["PUT", "/0.6/changeset/123/close"],
        ["GET", "/0.6/changeset/123.json"],
    ])
})

test("an upload that gets no answer, and leaves no sign that it went in, is not known to have failed", async () => {
    const uncertain = { ok: false, error_code: null, error_message: null, changeset_id: 123, uncertain: true }
    const answers = [changeset(0), () => ({ status: 503, text: "" }), timeout, () => ({ status: 200, text: "<html>busy</html>" })]
    for (const answer of answers) {
        const result = await engineWith({ "/0.6/changeset/123/upload": timeout, "/0.6/changeset/123.json": answer }).call("upload_osm", UPLOAD)
        assert.deepEqual(result, uncertain)
    }

    const unclosed = engineWith({ "/0.6/changeset/123/upload": timeout, "/0.6/changeset/123/close": timeout, "/0.6/changeset/123.json": changeset(0) })
    assert.deepEqual(await unclosed.call("upload_osm", UPLOAD), { ...uncertain, changeset_left_open: true })
})

test("an upload reads the relation afresh, and empties the caches for what comes after it", async () => {
    const relationReads = () => requests.filter((r) => r.url.startsWith(`${OSM}/0.6/relations?`)).length
    const download = () => engine.call("download_osm_change", { relationId: 1, route: ROUTE, tags: ROUTE.tags })

    await download()
    await download()
    assert.equal(relationReads(), 1) // the second from the cache

    await engine.call("upload_osm", UPLOAD)
    assert.equal(relationReads(), 2) // not from the cache

    await download()
    assert.equal(relationReads(), 3) // the cache was emptied
})

// A street with two stops, and a route along it.
const smallMap = () => ({
    nodes: { 1: at(0), 2: at(1), 90: at(0.5, 0.1), 101: at(0.2, -0.1), 102: at(0.8, -0.1) },
    nodeTags: { 101: PLATFORM("First"), 102: PLATFORM("Second") },
    ways: { 10: { nodes: [1, 2], tags: ROAD } },
    relations: { 1: { version: 5, tags: ROUTE_TAGS, members: [["node", 101, "platform"], ["node", 102, "platform"], ["way", 10, ""]] } },
})

test("after a conflict, refreshing the map data reads the relation as it is now", async () => {
    for (const [name, configuration] of SOURCES) {
        const map = smallMap()
        const engine = createEngine({ transport: makeWorld(map).transport })
        await engine.call("configure", configuration)
        const loaded = await engine.call("query", { relationId: 1 })
        const route = await engine.call("calc_route", calcInput(1, loaded))

        // someone else adds a member
        map.relations[1].version = 6
        map.relations[1].members.push(["node", 90, "guidepost"])
        const { error } = await engine.dispatch("upload_osm", { relationId: 1, route, tags: loaded.tags, accessToken: "t", relationVersion: loaded.relationVersion })
        assert.equal(error?.code, "relation_conflict", name)

        const refreshed = await engine.call("query", { relationId: 1, downloadHistory: loaded.downloadHistory, downloadTargets: [], reload: true })
        assert.equal(refreshed.relationVersion, 6, name)
        // the route calculated next is of that version too, and its change is
        // accepted; which ways are on the route is for the page to carry over
        for (const way of Object.values(refreshed.ways)) way.member = loaded.ways[way.id].member
        const again = await engine.call("calc_route", calcInput(1, refreshed))
        assert.equal(memberList(again).at(-1), "node/90:guidepost", name)
        const osc = await engine.call("download_osm_change", { relationId: 1, route: again, tags: refreshed.tags, relationVersion: refreshed.relationVersion })
        assert.match(osc, /<relation id="1" [^>]*version="6">/, name)
    }
})

test("a download is labelled with the source it came from, though another is chosen while it runs", async () => {
    for (const [name, { usePostpass = false }] of SOURCES) {
        const world = makeWorld(smallMap())
        let chosen = false
        const engine = createEngine({
            transport: async (method, url, ...rest) => {
                if (!chosen && !url.startsWith(OSM)) {
                    chosen = true
                    await engine.call("configure", { postpassUrl: POSTPASS_URL, usePostpass: !usePostpass })
                }
                return world.transport(method, url, ...rest)
            },
        })
        await engine.call("configure", { postpassUrl: POSTPASS_URL, usePostpass })
        const { dataSource, overpassTimestamp } = await engine.call("query", { relationId: 1 })
        assert.ok(chosen)
        assert.deepEqual([dataSource, overpassTimestamp], [name, "2026-01-01T00:00:00Z"])
    }
})

test("when one of several requests fails, those not sent yet are not sent", async () => {
    let sent = 0
    const calls = Array.from({ length: 100 }, (_, i) => async () => {
        sent++
        if (i === 1) throw new Error("503")
        await new Promise((resolve) => setImmediate(resolve))
    })
    await assert.rejects(gatherLimited(calls), /503/)
    // time for the requests under way to be answered
    for (let i = 0; i < 200; i++) await new Promise((resolve) => setImmediate(resolve))
    assert.equal(sent, OSM_MULTI_FETCH_CONCURRENCY)
})

test("changeset comments", () => {
    assert.equal(makeComment(5, { name: "Bus 1", ref: "1" }), "Updated route: Bus 1, #5")
    assert.equal(makeComment(5, { name: "Downtown", ref: "33" }), "Updated route: 33 Downtown, #5")
    assert.equal(makeComment(5, { ref: "33" }), "Updated route: 33, #5")
    assert.equal(makeComment(5, {}), "Updated route #5")
})

test("errors that have a remedy say which they are, and leave the page's wording to the page", async () => {
    const cases = [
        [429, "overpass_rate_limited"],
        [504, "overpass_unavailable"],
        ["unreachable", "overpass_unreachable"],
    ]
    for (const [failure, code] of cases) {
        engine.clearCaches()
        overpassStatus = { "https://a.example/api": failure, "https://b.example/api": failure }
        const { error } = await engine.dispatch("query", { relationId: 1 })
        assert.equal(error.code, code)
        assert.ok(!error.detail.includes("Settings"), error.detail)
    }

    // an error with nothing particular to do about it has no code at all
    engine.clearCaches()
    overpassStatus = { "https://a.example/api": 400, "https://b.example/api": 400 }
    const { error } = await engine.dispatch("query", { relationId: 1 })
    assert.deepEqual(Object.keys(error).sort(), ["detail", "status"])
})

test("the engine hands out its methods, and nothing of its insides", () => {
    assert.deepEqual(Object.keys(createEngine()).sort(), ["call", "clearCaches", "dispatch", "source"])
})
