// Which stop position goes with which platform where only local_ref tells
// them apart: London stop letters, the bays of a bus station
// (https://github.com/watmildon/humPTy-osm/issues/75).
import assert from "node:assert/strict"
import { test } from "node:test"
import { createEngine } from "../static/js/engine/engine.js"
import { buildStopCollections, stopFromData } from "../static/js/engine/stops.js"
import { calcInput } from "./support/calcInput.mjs"
import { ROUTE_TAGS, SOURCES, at, makeWorld, memberList } from "./support/world.mjs"

// Stops by how many metres east and north they are of a corner. The tags are
// those of the real stops, with the name and the local_ref that matter.
const stop = (id, tags, east, north) => stopFromData({ type: "node", id, lat: 51.49 + north / 111_320, lon: -0.17 + east / 69_300, tags })
const platform = (id, name, local_ref, ref, east, north) =>
    stop(id, { highway: "bus_stop", public_transport: "platform", name, ...(local_ref ? { local_ref } : {}), ...(ref ? { ref } : {}) }, east, north)
const position = (id, name, local_ref, east, north) => stop(id, { public_transport: "stop_position", name, ...(local_ref ? { local_ref } : {}) }, east, north)

const keyOf = (element) => element?.id ?? "-"
// in whatever order the stops come
const assertPairs = (stops, pairs) => {
    for (const list of [stops, [...stops].reverse()])
        assert.deepEqual(
            buildStopCollections(list)
                .map((c) => `${keyOf(c.platform)}+${keyOf(c.stop)}`)
                .sort(),
            pairs,
        )
}

test("a platform is not paired with the stop position across the street, which has another letter", () => {
    // Markham Street KN (469774120) and KB (10309578811)
    assertPairs([platform(1, "Markham Street", "KN", "76205", 0, 0), position(2, "Markham Street", "KB", 25, 10)], ["-+2", "1+-"])
})

test("a platform goes with the stop position of its letter, not with one of another letter or of none", () => {
    // Queensberry Place C (5043360450), V (6006853493) and C (5045040600)
    assertPairs(
        [platform(1, "Queensberry Place", "C", "57438", 0, 0), position(2, "Queensberry Place", "V", 28, 0), position(3, "Queensberry Place", "C", 0, 4)],
        ["-+2", "1+3"],
    )
    // nearer, and without a letter
    assertPairs([platform(1, "Marshalsea Road", "BE", "75633", 0, 0), position(2, "Marshalsea Road", null, 0, 7), position(3, "Marshalsea Road", "BE", 0, 8)], ["-+2", "1+3"])
})

test("stops with a like name and other letters nearby do not get in the way", () => {
    // Knightsbridge Station / Harrods KC (469760950, 1938240182) and Knightsbridge Station KD (469760951, 3088461875)
    assertPairs(
        [
            platform(1, "Knightsbridge Station / Harrods", "KC", "57002", 0, 0),
            position(2, "Knightsbridge Station / Harrods", "KC", -5, 7),
            platform(3, "Knightsbridge Station", "KD", "73576", 16, 47),
            position(4, "Knightsbridge Station", "KD", 21, 43),
        ],
        ["1+2", "3+4"],
    )
})

test("every bay of a bus station goes with its own stop position", () => {
    // Kraków MDA, on two levels: the platform (12089246391 and on) and the stop position of each bay
    const bays = {
        D1: [-1, 42, -1, 44],
        D2: [-1, 30, -1, 32],
        D3: [-1, 20, -1, 22],
        D4: [0, 10, 0, 12],
        D5: [0, 0, 0, 2],
        D6: [-2, -12, 0, -10],
        D7: [12, -1, 12, 1],
        D8: [12, 10, 12, 11],
        D9: [11, 21, 11, 21],
        D10: [11, 42, 11, 41],
        D11: [11, 61, 11, 60],
        D12: [11, 68, 11, 67],
        G1: [-2, 55, -2, 57],
        G2: [-2, 45, -2, 47],
        G3: [-2, 34, -2, 36],
        G4: [-2, 24, -2, 26],
        G5: [-2, 14, -2, 16],
        G6: [-2, 4, -2, 6],
        G7: [-2, -5, -2, -3],
        G8: [10, 7, 10, 5],
        G9: [10, 17, 10, 16],
        G10: [9, 26, 9, 26],
        G11: [9, 36, 9, 36],
        G12: [25, 49, 20, 48],
    }
    const stops = Object.entries(bays).flatMap(([bay, [east, north, stopEast, stopNorth]], i) => [
        platform(100 + i, `Kraków MDA (${bay})`, bay, null, east, north),
        position(200 + i, "Kraków MDA", bay, stopEast, stopNorth),
    ])
    assertPairs(stops, Object.keys(bays).map((_, i) => `${100 + i}+${200 + i}`))
})

test("a stop position with the letters of two platforms goes with both", () => {
    const name = "Bahnhof Stadelhofen"
    assertPairs([platform(1, name, "A", null, 0, 0), platform(2, name, "B", null, 12, 0), position(3, name, "A;B", 6, 3)], ["1+3", "2+3"])
})

test("a letter is the same in upper and lower case", () => {
    // nearer to the platform, a stop position of another letter
    assertPairs([platform(1, "Kings Road", "a", "123", 0, 0), position(2, "Kings Road", "B", 0, 4), position(3, "Kings Road", "A", 0, 7)], ["-+2", "1+3"])
})

test("a stop position without a letter still goes with the platform that has one", () => {
    assertPairs([platform(1, "Kings Road", "K", "123", 0, 0), position(2, "Kings Road", null, 0, 5)], ["1+2"])
})

for (const [source, settings] of SOURCES) {
    test(`${source}: a relation is not given the stop position of the other direction`, async () => {
        const PLATFORM = (name, local_ref, ref) => ({ highway: "bus_stop", public_transport: "platform", name, local_ref, ref })
        const definition = {
            nodes: { 1: at(0), 2: at(1), 3: at(2), 101: at(0, -0.1), 102: at(1, -0.1), 103: at(2, -0.1) },
            nodeTags: {
                101: PLATFORM("First", "A", "1"),
                102: PLATFORM("Markham Street", "KN", "76205"),
                2: { public_transport: "stop_position", bus: "yes", name: "Markham Street", local_ref: "KB" },
                103: PLATFORM("Last", "B", "3"),
            },
            ways: { 10: { nodes: [1, 2, 3], tags: { highway: "residential" } } },
            relations: { 1: { tags: ROUTE_TAGS, members: [["node", 101, "platform_entry_only"], ["node", 102, "platform"], ["node", 103, "platform_exit_only"], ["way", 10, ""]] } },
        }
        const engine = createEngine({ transport: makeWorld(definition).transport })
        await engine.call("configure", { overpassUrls: ["https://overpass.example/api/interpreter"], ...settings })
        const query = await engine.call("query", { relationId: 1 })
        const route = await engine.call("calc_route", calcInput(1, query))
        assert.deepEqual(memberList(route), ["node/101:platform_entry_only", "node/102:platform", "node/103:platform_exit_only", "way/10:"])
        assert.ok(route.warnings.some((w) => w.code === "unchanged"))
    })
}
