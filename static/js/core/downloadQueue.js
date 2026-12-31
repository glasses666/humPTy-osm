// Downloads map data for the open relation: more map around the ways the user
// adds to the route, and the same map again on request (a refresh). No DOM.
//
// One query runs at a time, and each is built when it starts, from the map
// cells the session has by then. So a refresh that is asked for during a
// download downloads what that download brought in as well, and a download
// asked for during a refresh adds to the refreshed data. Neither can put older
// data back over the other's.
//
// A download that fails is tried again, after a wait that doubles each time,
// and stops when it has failed MAX_ATTEMPTS times in a row. The user can also
// stop it (https://github.com/watmildon/humPTy-osm/issues/42). What it was to
// bring is kept until it is dismissed: it is downloaded when the user asks for
// it, or along with the map around the next way that needs some.
// A refresh that fails is reported to whoever asked for it.
//
// The engine cannot stop a query. One that is no longer wanted runs on there,
// but its answer is dropped, and it does not hold up the next.
//
// An answer for a relation that has been closed in the meantime is dropped
// (see "epoch" in session.js).
//
// call(method, model) -> promise: runs an engine method (see engineClient.js).
// schedule(fn, milliseconds): as setTimeout.
// onBusy(busy): called when there is map to download, and when none is left.
// onError(error): called for each failed download, before it is tried again.
// onStatus({ stage, error, retryIn, attempt }): called when the download that onBusy
// reported goes from one stage to the next:
//   "downloading"  error: why the last attempt failed, or null
//   "waiting"      to be tried again, in retryIn milliseconds; error: why
//   "stopped"      until the user asks for it; error: why, or null when it was
//                  the user who stopped it
// attempt: which one it is, or will be, of MAX_ATTEMPTS; null when stopped

import { cellKey } from "../engine/geo.js"

export const MIN_RETRY_INTERVAL = 1000
export const MAX_RETRY_INTERVAL = 30000
export const MAX_ATTEMPTS = 8 // a minute and a half of waiting, and the attempts themselves

export const createDownloadQueue = ({ session, call, schedule = (fn, ms) => setTimeout(fn, ms), onBusy = () => {}, onError = () => {}, onStatus = () => {} }) => {
    let epoch = session.epoch
    let waitingCells = [] // to download next
    let downloadingCells = [] // being downloaded, or waiting to be tried again
    let refreshes = [] // { resolve, reject } of the refreshes asked for
    let refreshing = [] // those that the running query answers
    let running = null // the query that runs: { download }, whether it is one or a refresh
    let retry = null // the wait for the next attempt, if there is one
    let retryInterval = MIN_RETRY_INTERVAL
    let failures = 0 // in a row
    let lastError = null
    let stopped = false
    let busy = false
    let reported = null // the last status

    const report = () => {
        const now = downloadingCells.length > 0 || waitingCells.length > 0

        if (!now) reported = null
        else {
            const stage = stopped ? "stopped" : retry ? "waiting" : "downloading"
            const status = { stage, error: lastError, retryIn: retry?.milliseconds ?? null, attempt: stopped ? null : failures + 1 }
            if (!reported || Object.keys(status).some((key) => status[key] !== reported[key])) {
                reported = status
                onStatus(status)
            }
        }

        if (now === busy) return
        busy = now
        onBusy(busy)
    }

    // As before the first attempt.
    const startAfresh = () => {
        retry = null
        retryInterval = MIN_RETRY_INTERVAL
        failures = 0
        lastError = null
        stopped = false
    }

    const stop = () => {
        retry = null
        stopped = true
        waitingCells = [...downloadingCells, ...waitingCells]
        downloadingCells = []
    }

    // Another relation, or none: what was asked for the last one no longer counts.
    const followSession = () => {
        if (epoch === session.epoch) return
        epoch = session.epoch

        waitingCells = []
        downloadingCells = []
        running = null
        startAfresh()

        for (const { resolve } of [...refreshing, ...refreshes]) resolve(false)
        refreshing = []
        refreshes = []

        report()
    }

    // -> { data } | { error } | { stale: true }
    const query = async (model, download) => {
        const startedIn = session.epoch
        const self = { download }
        running = self

        const answer = await call("query", { relationId: session.relationId, downloadHistory: session.downloadHistory, ...model }).then(
            (data) => ({ data }),
            (error) => ({ error }),
        )
        const wanted = running === self && startedIn === session.epoch
        if (running === self) running = null
        return wanted ? answer : { stale: true }
    }

    const refresh = async () => {
        const asked = refreshes
        refreshing = asked
        refreshes = []

        const answer = await query({ downloadTargets: [], reload: true }, false)

        // the relation was closed: followSession answers those who asked
        if (answer.stale) {
            next()
            return
        }

        refreshing = []
        if (answer.error) for (const { reject } of asked) reject(answer.error)
        else {
            // asked for by the user: the changes carry on from the relation as it is now
            session.load(answer.data, null, { rebase: true })
            for (const { resolve } of asked) resolve(true)
        }

        next()
    }

    const download = async () => {
        const answer = await query({ downloadTargets: downloadingCells }, true)

        if (answer.stale) {
            next()
            return
        }

        if (answer.error) {
            // back off: the usual cause is a rate-limited or overloaded server
            onError(answer.error)
            lastError = answer.error
            failures++

            if (failures >= MAX_ATTEMPTS) stop()
            else {
                const self = { milliseconds: retryInterval }
                retry = self
                schedule(() => {
                    // the relation was closed, or the user did not wait
                    if (retry !== self || epoch !== session.epoch) return
                    retry = null
                    // a refresh may be running, and hold up the download
                    report()
                    next()
                }, retryInterval)
                retryInterval = Math.min(retryInterval * 2, MAX_RETRY_INTERVAL)
            }
            report()

            // a refresh can run in the meantime
            next()
            return
        }

        startAfresh()
        downloadingCells = []
        session.load(answer.data)
        report()
        next()
    }

    // Starts what is to be done next, unless a query is running.
    const next = () => {
        followSession()
        if (running || session.relationId === null) return

        if (refreshes.length > 0) {
            refresh()
            return
        }

        if (retry || stopped) return

        if (downloadingCells.length === 0) {
            if (waitingCells.length === 0) return
            downloadingCells = waitingCells
            waitingCells = []
        }

        report()
        download()
    }

    // Asks for the given map cells, leaving out those already asked for.
    const request = (cells) => {
        followSession()

        const known = new Set([...waitingCells, ...downloadingCells].map(cellKey))
        for (const cell of cells) {
            if (known.has(cellKey(cell))) continue
            known.add(cellKey(cell))
            waitingCells.push(cell)
        }
        // one that was stopped goes along with it
        if (stopped) startAfresh()

        report()
        next()
    }

    // the surroundings of ways added to the route may have to be downloaded
    session.on("edit", ({ changes }) => {
        const cells = changes.ways.flatMap(([id, member]) => (member ? (session.downloadTriggers?.[id] ?? []) : []))
        if (cells.length > 0) request(cells)
    })

    session.on("clear", followSession)

    return {
        // Downloads the map that is loaded again, keeping the user's changes.
        // Resolves to true when the session has the new data, to false when
        // the relation was closed in the meantime; rejects when it failed.
        refresh() {
            followSession()
            if (session.relationId === null) return Promise.resolve(false)

            const result = new Promise((resolve, reject) => refreshes.push({ resolve, reject }))
            next()
            return result
        },

        // Stops the download, or the wait to try it again.
        stop() {
            followSession()
            if (!busy || stopped) return
            if (running?.download) running = null
            stop()
            lastError = null
            report()
            next() // a refresh may be waiting for it
        },

        // Tries again now: a download that was stopped, or one that waits.
        retry() {
            followSession()
            if (!retry && !stopped) return
            startAfresh()
            report()
            next()
        },

        // Gives up on a download that was stopped. Taking the way off the
        // route and adding it again asks for the same map again.
        dismiss() {
            followSession()
            if (!stopped) return
            waitingCells = []
            startAfresh()
            report()
        },

        get busy() {
            return busy
        },
    }
}
