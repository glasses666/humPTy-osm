// The bar at the bottom right of the map while more map is downloaded: what
// the download is doing, why it failed, and buttons to stop it or to try
// again (https://github.com/watmildon/humPTy-osm/issues/42).
import { describeDownload, describeDownloadError } from "./core/text.js"
import { addMapControl } from "./map.js"
import { createElementFromHTML } from "./utils.js"

const bar = createElementFromHTML(`
    <div class="maplibregl-ctrl maplibregl-ctrl-group download-bar d-none" role="group" aria-label="Map data download">
        <p class="download-bar-title mb-0" role="status"></p>
        <div class="progress">
            <div class="progress-bar progress-bar-striped progress-bar-animated w-100"></div>
        </div>
        <p class="download-bar-detail small mb-0"></p>
        <div class="download-bar-buttons">
            <button type="button" class="btn btn-sm btn-primary" data-action="retry"></button>
            <button type="button" class="btn btn-sm btn-outline-secondary" data-action="stop"></button>
            <button type="button" class="btn btn-sm btn-outline-secondary" data-action="dismiss"></button>
        </div>
    </div>`)
const title = bar.querySelector(".download-bar-title")
const progress = bar.querySelector(".progress")
const detail = bar.querySelector(".download-bar-detail")
const buttons = bar.querySelectorAll("button")
addMapControl(bar, "bottom-right")

// Only what differs is written: the title is read out when it changes.
const setText = (element, text) => {
    if (element.textContent !== text) element.textContent = text
}

const show = (status) => {
    const { stage } = status
    const text = describeDownload(status)
    bar.classList.toggle("download-bar-failed", stage !== "downloading")
    progress.classList.toggle("d-none", stage !== "downloading")
    setText(title, text.title)
    setText(detail, text.detail)
    for (const button of buttons) {
        const label = text[button.dataset.action]
        button.classList.toggle("d-none", !label)
        setText(button, label ?? "")
    }
}

let countdown = null

export const showDownloadStatus = ({ stage, error, retryIn, attempt }) => {
    clearInterval(countdown)
    const reason = error ? describeDownloadError(error) : null
    const until = performance.now() + (retryIn ?? 0)
    const update = () => show({ stage, error: reason, attempt, seconds: Math.max(1, Math.ceil((until - performance.now()) / 1000)) })
    update()
    if (stage === "waiting") countdown = setInterval(update, 1000)
}

export const setDownloadBarVisible = (visible) => {
    bar.classList.toggle("d-none", !visible)
    if (!visible) clearInterval(countdown)
}

// actions: { retry, stop, dismiss }, what the buttons do.
export const onDownloadBarClick = (actions) => {
    for (const button of buttons) button.onclick = () => actions[button.dataset.action]()
}
