// Editing the relation's tags (https://github.com/watmildon/humPTy-osm/issues/4):
// the changes themselves (engine/tags.js), undo, the session and drafts, the
// rows of the table, and what comes out in the change file.
import assert from "node:assert/strict"
import { test } from "node:test"

import { createHistory, endpointEntry, isEmptyEntry, stopEntry, tagEntry, waysEntry } from "../static/js/core/history.js"
import { createSession } from "../static/js/core/session.js"
import { editRows, summaryRows, tagRows } from "../static/js/core/tagRows.js"
import { createEngine } from "../static/js/engine/engine.js"
import { applyTagChanges, effectiveTagChanges, isNeededTag, newKeyProblem, tagChangeProblem, tagValue } from "../static/js/engine/tags.js"
import { parseXml } from "../static/js/engine/xml.js"
import { calcInput } from "./support/calcInput.mjs"
import { result } from "./support/session_data.mjs"
import { PLATFORM, ROAD, ROUTE_TAGS, codes, makeWorld } from "./support/world.mjs"

const TAGS = { ...ROUTE_TAGS, from: "A", to: "B" }

// --- changes ---

test("changes are made to the tags: in place, new ones last, null takes a tag off", () => {
    const changed = applyTagChanges({ a: "1", b: "2", c: "3" }, { b: "two", a: null, d: "4" })
    assert.deepEqual(Object.entries(changed), [
        ["b", "two"],
        ["c", "3"],
        ["d", "4"],
    ])
    assert.deepEqual(applyTagChanges({ a: "1" }, { z: null }), { a: "1" })
    assert.deepEqual(effectiveTagChanges({ a: "1", b: "2" }, { a: "1", b: null, c: null, d: "4" }), { b: null, d: "4" })
})

test("a key that every object has is not a tag of every relation", () => {
    assert.equal(tagValue({}, "constructor"), null)
    assert.equal(applyTagChanges({}, { constructor: "x" }).constructor, "x")
    assert.equal(tagChangeProblem(TAGS, "toString", "x"), null)
})

test("a tag needs a key and a value, of at most 255 characters as OpenStreetMap counts them", () => {
    assert.equal(tagChangeProblem(TAGS, "to", "Harbour"), null)
    assert.equal(tagChangeProblem(TAGS, "to", null), null)
    assert.match(tagChangeProblem(TAGS, "", "x"), /needs a key/)
    assert.match(tagChangeProblem(TAGS, "to", ""), /needs a value/)
    assert.equal(tagChangeProblem(TAGS, "to", "🚌".repeat(255)), null)
    assert.match(tagChangeProblem(TAGS, "to", "x".repeat(256)), /value is longer than 255/)
    assert.match(tagChangeProblem(TAGS, "k".repeat(256), "x"), /key is longer than 255/)
})

test("the tags that make it a route this editor can open cannot be broken", () => {
    for (const key of ["type", "route", "public_transport:version"]) {
        assert.match(tagChangeProblem(TAGS, key, null), new RegExp(key))
        assert.match(tagChangeProblem(TAGS, key, "something"), new RegExp(key))
    }
    // the map was loaded for a bus: not a tram, but a trolleybus drives on the same roads
    assert.notEqual(tagChangeProblem(TAGS, "route", "tram"), null)
    assert.equal(tagChangeProblem(TAGS, "route", "trolleybus"), null)
})

test("a new tag needs a key that looks like one, and that the relation does not have", () => {
    for (const key of ["via", "public_transport:version:note", "name:zh-Hant", "駅"]) assert.equal(newKeyProblem(TAGS, key), null, key)
    assert.match(newKeyProblem(TAGS, "to"), /already has the tag to/)
    assert.match(newKeyProblem(TAGS, "via=Harbour"), /no =/)
    assert.match(newKeyProblem(TAGS, "opening hours"), /no spaces/)

    // one that the relation has already can be changed and taken off
    assert.equal(tagChangeProblem({ ...TAGS, "opening hours": "24/7" }, "opening hours", "Mo-Fr"), null)
    assert.equal(tagChangeProblem({ ...TAGS, "opening hours": "24/7" }, "opening hours", null), null)
})

// --- undo ---

test("a tag's change is an entry to undo, and setting what is there is none", () => {
    const state = { relationTags: { to: "B" }, tagChanges: {} }
    const change = tagEntry("Change tag to", "to", "C", state)
    assert.deepEqual(change.tags, [{ key: "to", before: null, after: { value: "C" } }])
    assert.deepEqual(tagEntry("x", "to", "B", { ...state, tagChanges: { to: "C" } }).tags, [{ key: "to", before: { value: "C" }, after: null }])
    assert.deepEqual(tagEntry("x", "to", null, state).tags, [{ key: "to", before: null, after: { value: null } }])

    assert.ok(isEmptyEntry(tagEntry("x", "to", "B", state)))
    assert.ok(isEmptyEntry(tagEntry("x", "to", "C", { ...state, tagChanges: { to: "C" } })))
    assert.ok(isEmptyEntry(tagEntry("x", "note", null, state)), "a tag that is not there cannot be taken off")

    const history = createHistory()
    history.load(JSON.parse(JSON.stringify({ undo: [change], redo: [] })))
    assert.equal(history.undoLabel, "Change tag to")
    for (const bad of [{ key: 1, before: null, after: null }, { key: "to", after: null }, { key: "to", before: null, after: { value: 5 } }, { key: "to", before: null, after: "C" }, null]) {
        history.load({ undo: [{ label: "x", tags: [bad] }], redo: [] })
        assert.equal(history.undoLabel, null, JSON.stringify(bad))
    }
})

// --- the session ---

const opened = (data = result({ tags: TAGS })) => {
    const session = createSession()
    session.open(5)
    session.load(data)
    return session
}
const set = (session, key, value) => session.commit(tagEntry(`Set ${key}`, key, value, session))

test("the user's changes are in the session's tags and go to the calculation, with undo and redo", () => {
    const session = opened()
    const names = []
    for (const event of ["route", "edit"]) session.on(event, () => names.push(event))
    assert.equal("tagChanges" in session.calcInput(), false, "nothing changed yet")

    assert.deepEqual(set(session, "to", "C").tags, [["to", { value: "C" }]])
    assert.deepEqual(names, ["route", "edit"], "the route there was is dropped: it is uploaded with its tags")
    set(session, "from", null)
    set(session, "via", "X")
    assert.deepEqual(session.tags, { ...ROUTE_TAGS, to: "C", via: "X" })
    assert.deepEqual(session.relationTags, TAGS)
    assert.deepEqual(session.calcInput().tags, session.tags)
    assert.deepEqual(session.calcInput().tagChanges, { to: "C", from: null, via: "X" })

    assert.equal(set(session, "to", "C"), null, "no change")

    session.undo()
    session.undo()
    session.undo()
    assert.deepEqual(session.tags, TAGS)
    assert.deepEqual(session.tagChanges, {})
    session.redo()
    assert.equal(session.tags.to, "C")

    // a change of another kind does not mention tags
    assert.equal("tags" in session.commit(waysEntry("Add way", [session.ways["4"]], true)), false)

    session.clear()
    assert.equal(session.tags, null)
    assert.deepEqual(session.tagChanges, {})
})

test("a refresh keeps the user's changes, and takes every other tag as it is on OpenStreetMap now", () => {
    const session = opened()
    set(session, "to", "C")
    set(session, "from", "Mine")

    // someone else changed two tags, one of them the user's too, and added one
    const theirs = { ...TAGS, name: "Bus 1: new", from: "Theirs", operator: "Op" }
    session.load(result({ tags: theirs, fetchMerge: true, relationVersion: 8 }), null, { rebase: true })
    assert.deepEqual(session.tags, { ...theirs, to: "C", from: "Mine" })

    // undone, the tag is as it is there now, not as it was: that would undo their change
    session.undo()
    assert.equal(session.tags.from, "Theirs")
    assert.deepEqual(session.tagChanges, { to: "C" })

    // made there as well: no change any more
    session.load(result({ tags: { ...theirs, to: "C" }, fetchMerge: true }), null, { rebase: true })
    assert.deepEqual(session.tagChanges, {})

    // loaded as on OpenStreetMap: the changes are gone
    set(session, "to", "D")
    session.load(result({ tags: TAGS }))
    assert.deepEqual(session.tags, TAGS)
})

test("a draft keeps the changed tags, and restores them on the tags there are then", () => {
    const restore = (draft, tags = TAGS) => {
        const restored = createSession()
        restored.open(5)
        restored.load(result({ tags, fetchMerge: true }), JSON.parse(JSON.stringify(draft)))
        return restored
    }
    const session = opened()
    set(session, "to", "C")
    set(session, "from", null)
    const { draft, history } = session.toDraft()
    assert.deepEqual(draft.tagChanges, { to: "C", from: null })

    const restored = restore({ ...draft, history }, { ...TAGS, operator: "Op" })
    assert.deepEqual(restored.tags, { ...ROUTE_TAGS, to: "C", operator: "Op" })
    restored.undo()
    assert.equal(restored.tags.from, "A")

    // without changes, a draft is as it was before they were kept
    session.undo()
    session.undo()
    assert.equal("tagChanges" in session.toDraft().draft, false)
    assert.deepEqual(restore(session.toDraft().draft).tags, TAGS)

    // what cannot be read is not taken
    for (const bad of ["nope", null, ["x"], 5]) assert.deepEqual(restore({ ...draft, tagChanges: bad }).tags, TAGS)
    assert.deepEqual(restore({ ...draft, tagChanges: { to: 5, from: "Z" } }).tags, { ...TAGS, from: "Z" })
})

test("the relation goes by its changed name, also in the list of drafts", () => {
    const session = opened()
    assert.equal(session.nameOrRef, "Line 5")
    set(session, "name", "Bus 1: A => C")
    assert.equal(session.nameOrRef, "Bus 1: A => C")
    assert.equal(session.toDraft().draft.nameOrRef, "Bus 1: A => C")
    set(session, "name", null)
    assert.equal(session.nameOrRef, "1", "the number, without a name")
})

// --- the table ---

test("the table has every tag while editing, and otherwise the interesting and the changed ones", () => {
    const rows = tagRows({ type: "route", to: "B", from: "A", colour: "red", note: "n" }, { type: "route", to: "C", from: "A", note: "n", via: "X", wheelchair: "yes" })
    assert.deepEqual(rows, [
        { key: "type", value: "route", original: "route" },
        { key: "to", value: "C", original: "B" },
        { key: "from", value: "A", original: "A" },
        { key: "colour", value: null, original: "red" },
        { key: "note", value: "n", original: "n" },
        { key: "via", value: "X", original: null },
        { key: "wheelchair", value: "yes", original: null },
    ])
    assert.deepEqual(
        summaryRows(rows).map((row) => row.key),
        ["note", "from", "via", "to", "colour", "wheelchair"],
    )
})

test("while editing, the standard tags come first, those that cannot be taken off last, and the others keep their order", () => {
    const tags = { name: "Bus 1", "public_transport:version": "2", from: "A", route: "bus", type: "route" }
    const rows = tagRows({ ...tags, colour: "red" }, tags)
    assert.deepEqual(
        editRows(rows, tags).map((row) => row.key),
        ["name", "ref", "operator", "network", "from", "to", "via", "colour", "public_transport:version", "route", "type"],
    )
    assert.equal(isNeededTag(tags, "name"), false)
    assert.equal(isNeededTag(tags, "disused:route"), false, "a tag that is not there")

    // the tag that says the vehicle is another one on a route out of use
    const disused = { "disused:route": "tram", type: "disused:route", route: "bus", "public_transport:version": "2" }
    assert.deepEqual(Object.keys(disused).filter((key) => isNeededTag(disused, key)), ["disused:route", "type", "public_transport:version"])
})

test("while editing, a standard tag the relation does not have is a field to fill in", () => {
    const rowOf = (relationTags, tags, key) => editRows(tagRows(relationTags, tags), tags).filter((row) => row.key === key)
    assert.deepEqual(rowOf(ROUTE_TAGS, ROUTE_TAGS, "via"), [{ key: "via", value: null, original: null }])
    // filled in, it is a new tag; taken off, a tag of the relation keeps its value to put back
    assert.deepEqual(rowOf(ROUTE_TAGS, { ...ROUTE_TAGS, via: "X" }, "via"), [{ key: "via", value: "X", original: null }])
    assert.deepEqual(rowOf({ ...ROUTE_TAGS, via: "X" }, ROUTE_TAGS, "via"), [{ key: "via", value: null, original: "X" }])
    // and without editing there are no empty fields
    assert.deepEqual(summaryRows(tagRows(ROUTE_TAGS, ROUTE_TAGS)).filter((row) => row.value === null), [])
})

test("the route's number is shown without editing the tags, as the title has the name", () => {
    assert.deepEqual(
        summaryRows(tagRows(TAGS, TAGS)).map((row) => row.key),
        ["ref", "from", "to"],
    )
})

// --- the change file ---

const load = async () => {
    const definition = {
        nodes: { 1: [47.605, -122.335], 2: [47.605, -122.334], 3: [47.605, -122.333], 101: [47.6049, -122.3349], 102: [47.6049, -122.3331] },
        nodeTags: { 101: PLATFORM("First"), 102: PLATFORM("Second") },
        ways: { 10: { nodes: [1, 2], tags: ROAD }, 11: { nodes: [2, 3], tags: ROAD } },
        relations: {
            1: {
                tags: { ...TAGS, note: 'Fish & "chips"' },
                members: [
                    ["node", 101, "platform_entry_only"],
                    ["node", 102, "platform_exit_only"],
                    ["way", 10, ""],
                    ["way", 11, ""],
                ],
            },
        },
    }
    const engine = createEngine({ transport: makeWorld(definition).transport })
    const session = createSession()
    session.open(1)
    session.load(await engine.call("query", { relationId: 1 }))
    return { relations: definition.relations, engine, session }
}
const uploadedRelation = async (engine, route) => {
    const osc = parseXml(await engine.call("download_osm_change", { relationId: 1, route, relationVersion: 3 }), { forceList: ["tag", "member"] })
    const { relation } = osc.osmChange.modify
    return { tags: relation.tag.map((t) => [t["@k"], t["@v"]]), members: relation.member.map((m) => `${m["@type"]}/${m["@ref"]}:${m["@role"]}`) }
}

test("a change of tags alone is a change to upload, with the members as they were", async () => {
    const { engine, session } = await load()
    const before = await engine.call("calc_route", session.calcInput())
    assert.deepEqual(codes(before), ["unchanged"])
    assert.equal("tagChanges" in before, false)

    set(session, "to", 'C & "D"')
    set(session, "from", null)
    set(session, "via", "X")
    const route = await engine.call("calc_route", session.calcInput())
    assert.deepEqual(codes(route), ["tags_removed"], "from is a tag that a route should have")

    const { tags, members } = await uploadedRelation(engine, route)
    assert.deepEqual(tags, [...Object.entries(ROUTE_TAGS), ["to", 'C & "D"'], ["note", 'Fish & "chips"'], ["via", "X"]])
    assert.deepEqual(members, ["node/101:platform_entry_only", "node/102:platform_exit_only", "way/10:", "way/11:"])

    // undone: nothing to upload again
    for (let i = 0; i < 3; i++) session.undo()
    assert.deepEqual(codes(await engine.call("calc_route", session.calcInput())), ["unchanged"])
})

test("a change that is on OpenStreetMap already is nothing to upload", async () => {
    const { engine, session } = await load()
    const route = await engine.call("calc_route", { ...session.calcInput(), tagChanges: { to: "B", via: null } })
    assert.deepEqual(codes(route), ["unchanged"])
})

test("making the route a roundtrip counts in the same calculation", async () => {
    const { engine, session } = await load()
    set(session, "roundtrip", "yes")
    assert.ok(codes(await engine.call("calc_route", session.calcInput())).includes("not_roundtrip"))
})

test("a roundtrip that is neither yes nor no gets a warning, also one that the relation has already", async () => {
    const { relations, engine, session } = await load()
    for (const [value, warned] of [["yes", false], ["no", false], ["Yes", true], ["maybe", true]]) {
        set(session, "roundtrip", value)
        const { warnings } = await engine.call("calc_route", session.calcInput())
        const found = warnings.find((w) => w.code === "roundtrip_value")
        assert.equal(Boolean(found), warned, value)
        if (found) {
            assert.equal(found.severity, 0)
            assert.ok(found.message.includes(`"${value}"`), found.message)
        }
    }

    relations[1].tags.roundtrip = "true"
    engine.clearCaches()
    session.open(1)
    session.load(await engine.call("query", { relationId: 1 }))
    assert.deepEqual(codes(await engine.call("calc_route", session.calcInput())), ["unchanged", "roundtrip_value"])
})

test("taking off the name, number or an end of the route gets a warning; never having had it does not", async () => {
    const { relations, engine, session } = await load()
    const removed = async () => (await engine.call("calc_route", session.calcInput())).warnings.find((w) => w.code === "tags_removed")

    set(session, "note", null)
    assert.equal(await removed(), undefined, "any other tag")
    set(session, "to", null)
    set(session, "name", null)
    assert.deepEqual(await removed(), {
        severity: 0,
        code: "tags_removed",
        message: "You removed tags that a route should have: name, to",
        extra: ["name", "to"],
    })
    session.undo()
    session.undo()
    assert.equal(await removed(), undefined)

    delete relations[1].tags.ref
    engine.clearCaches()
    session.load(await engine.call("query", { relationId: 1 }))
    set(session, "via", "X")
    assert.equal(await removed(), undefined)
})

test("changed tags do not get past a relation that someone else changed", async () => {
    const { relations, engine, session } = await load()
    set(session, "to", "C")
    const route = await engine.call("calc_route", session.calcInput())
    relations[1].version = 4
    engine.clearCaches()
    const { error } = await engine.dispatch("download_osm_change", { relationId: 1, route, relationVersion: session.baseVersion })
    assert.equal(error.code, "relation_conflict")
})

test("a calculation without tag changes, as by a script, uploads the tags as they are", async () => {
    const { engine } = await load()
    const query = await engine.call("query", { relationId: 1 })
    const route = await engine.call("calc_route", calcInput(1, query))
    assert.deepEqual((await uploadedRelation(engine, route)).tags, Object.entries(query.tags))
})

// --- the ends of the route, and the tags that describe them ---

// A street with the stops Alpha, Beta, Gamma and Delta, all but Delta on the
// route. (https://github.com/watmildon/humPTy-osm/issues/92)
// change: makes other changes to the map before it is loaded
const NAMES = { 101: "Alpha", 102: "Beta", 103: "Gamma", 104: "Delta" }
const END_TAGS = { ...ROUTE_TAGS, from: "Alpha", to: "Gamma", name: "Bus 1: Alpha => Gamma" }
const loadEnds = async ({ tags = END_TAGS, names = {}, stops = [101, 102, 103], ways = [10, 11, 12], change = () => {} } = {}) => {
    const place = (east, north = 0) => [47.605 + north, -122.335 + east * 0.0012]
    const definition = {
        nodes: { 1: place(0), 2: place(1), 3: place(2), 4: place(3), 5: place(4), 101: place(0.5, -0.0001), 102: place(1.5, -0.0001), 103: place(2.5, -0.0001), 104: place(3.5, -0.0001) },
        nodeTags: Object.fromEntries(Object.entries({ ...NAMES, ...names }).map(([id, name]) => [id, PLATFORM(name)])),
        ways: { 10: { nodes: [1, 2], tags: ROAD }, 11: { nodes: [2, 3], tags: ROAD }, 12: { nodes: [3, 4], tags: ROAD }, 13: { nodes: [4, 5], tags: ROAD } },
        relations: { 1: { tags, members: [...stops.map((id) => ["node", id, "platform"]), ...ways.map((id) => ["way", id, ""])] } },
    }
    change(definition)
    const engine = createEngine({ transport: makeWorld(definition).transport })
    const session = createSession()
    session.open(1)
    session.load(await engine.call("query", { relationId: 1 }))
    const stop = (id, member) => session.commit(stopEntry("x", session.stops.find((c) => c.platform?.id === String(id)), member))
    const setWays = (ids, member) => session.commit(waysEntry("x", ids.map((id) => session.ways[id]), member))
    const end = (which, id) => session.commit(endpointEntry("x", which, which === "start" ? session.startWay : session.stopWay, session.ways[id]))
    const calculate = () => engine.call("calc_route", session.calcInput())
    const warned = async () => (await calculate()).warnings.find((w) => w.code === "end_tags_unchanged")
    return { session, stop, setWays, end, calculate, warned }
}
// ends the route at Beta
const endAtBeta = ({ stop, setWays, end }) => {
    stop(103, false)
    end("stop", 11)
    setWays([12], false)
}

test("a route that ends at another stop gets a warning about to and name, until they are changed", async () => {
    const route = await loadEnds()
    assert.equal(await route.warned(), undefined)

    endAtBeta(route)
    assert.deepEqual(await route.warned(), {
        severity: 0,
        code: "end_tags_unchanged",
        message: 'The route now ends at "Beta". Check that these tags still fit: to, name',
        extra: ["to", "name"],
    })
    set(route.session, "to", "Beta")
    assert.deepEqual((await route.warned()).extra, ["name"])
    set(route.session, "name", "Bus 1: Alpha => Beta")
    assert.deepEqual(codes(await route.calculate()), [])
})

test("a route that starts at another stop gets a warning about from and name", async () => {
    const route = await loadEnds()
    route.stop(101, false)
    route.end("start", 11)
    route.setWays([10], false)
    const { message, extra } = await route.warned()
    assert.equal(message, 'The route now starts at "Beta". Check that these tags still fit: from, name')
    assert.deepEqual(extra, ["from", "name"])
})

test("a stop added after the last one changes the end of the route", async () => {
    const route = await loadEnds()
    route.setWays([13], true)
    route.end("stop", 13)
    route.stop(104, true)
    assert.deepEqual((await route.warned()).extra, ["to", "name"])
})

test("a route turned round has other ends, though its stops are the same", async () => {
    const route = await loadEnds()
    route.end("start", 12)
    route.end("stop", 10)
    const { message, extra } = await route.warned()
    assert.equal(message, 'The route now starts at "Gamma" and ends at "Alpha". Check that these tags still fit: from, to, name')
    assert.deepEqual(extra, ["from", "to", "name"])
})

test("a stop changed in the middle, or stops listed out of order, leave the ends as they are", async () => {
    const middle = await loadEnds()
    middle.stop(102, false)
    assert.deepEqual(codes(await middle.calculate()), [])

    // the editor puts these in order, which is not the user's doing
    for (const stops of [[102, 101, 103], [101, 103, 102], [103, 102, 101]]) assert.equal(await (await loadEnds({ stops })).warned(), undefined, String(stops))
})

test("the stop position and the platform of one stop are the same end", async () => {
    // Alpha and Gamma have a stop position on the street that the relation
    // does not list: the editor adds it, before the platform. The tags name no
    // stop, so that only the stops say whether an end has moved
    const position = (name) => ({ public_transport: "stop_position", bus: "yes", name })
    const tags = { ...ROUTE_TAGS, from: "Downtown", to: "Harbour", name: "Bus 1: Downtown => Harbour" }
    const route = await loadEnds({ tags, change: ({ nodeTags }) => Object.assign(nodeTags, { 1: position("Alpha"), 4: position("Gamma") }) })
    const { members } = await route.calculate()
    assert.deepEqual(
        members.filter((m) => m.type === "node").map((m) => String(m.id)),
        ["1", "101", "102", "4", "103"],
    )
    assert.equal(await route.warned(), undefined)
})

test("a last stop that is not loaded is not where the route ends", async () => {
    // a platform mapped as a relation that cannot be shown (it has no nodes)
    const change = (definition) => {
        definition.relations[1].members.splice(3, 0, ["relation", 77, "platform"])
        definition.relations[77] = { tags: { type: "multipolygon", public_transport: "platform" }, members: [] }
    }
    const route = await loadEnds({ change })
    assert.ok(codes(await route.calculate()).includes("members_not_loaded"))
    assert.equal(await route.warned(), undefined)

    // it stays last in the list, and does not hide that the end has moved
    endAtBeta(route)
    assert.deepEqual((await route.warned()).extra, ["to", "name"])
})

test("tags that still say where the route ends get no warning", async () => {
    // another bay of the same station
    const bays = await loadEnds({ names: { 102: "Gamma - Bay 2", 103: "Gamma - Bay 1" } })
    endAtBeta(bays)
    assert.equal(await bays.warned(), undefined)

    // as whole words only
    const longer = await loadEnds({ names: { 102: "Gammaton" } })
    endAtBeta(longer)
    assert.deepEqual((await longer.warned()).extra, ["to", "name"])
})

test("only the tags that the relation has, and that describe its ends, are named", async () => {
    for (const [tags, extra] of [
        [{ ...END_TAGS, name: undefined }, ["to"]],
        [ROUTE_TAGS, undefined], // "Bus 1" says nothing of where it goes
        [{ ...ROUTE_TAGS, name: "Bus 1: Alpha → Gamma" }, ["name"]],
    ]) {
        const route = await loadEnds({ tags: JSON.parse(JSON.stringify(tags)) })
        endAtBeta(route)
        assert.deepEqual((await route.warned())?.extra, extra, JSON.stringify(tags))
    }
})

test("while the route has errors, nothing is said about the tags of its ends", async () => {
    const route = await loadEnds()
    route.stop(103, false)
    route.setWays([11], false) // a gap
    const { warnings } = await route.calculate()
    assert.ok(warnings.some((w) => w.severity > 0))
    assert.equal(await route.warned(), undefined)
})
