import { button, element } from "./dom.js";
// Anam's public styles for Cara 4: https://anam.ai/docs/personas/director-notes
const STYLES = ["neutral", "happy", "warm", "playful", "supportive", "sad", "angry", "distressed"];
const FACE_STATES = {
    ready: "The face is ready.",
    seeding: "The face is still being made.",
    failed: "The face could not be made. It is tried again later.",
    stock: "No picture yet: a stock face is shown.",
};
// What the supply takes, by its docs/architecture.md.
const PICTURE_TYPES = ["image/png", "image/jpeg", "image/webp"];
const PICTURE_MAX_BYTES = 3_000_000;
const PICTURE_MAX_SIDE = 2_048;
const LAST_PERSONA = "anam-avatar.persona";
const messageOf = (error) => (error instanceof Error ? error.message : String(error));
export function lastPersona() {
    try {
        const { id, label, agentId } = JSON.parse(localStorage.getItem(LAST_PERSONA) ?? "");
        return id && label && agentId ? { id, label, agentId } : undefined;
    }
    catch {
        return undefined;
    }
}
export function personaIdFrom(label) {
    const id = label.normalize("NFD").toLowerCase().replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    return id || `persona-${Date.now().toString(36)}`;
}
async function readPicture(file) {
    let picture = file;
    if (file.size > PICTURE_MAX_BYTES || !PICTURE_TYPES.includes(file.type)) {
        const image = await createImageBitmap(file).catch(() => {
            throw new Error("This browser cannot open the picture. Use a PNG, JPEG or WebP file.");
        });
        const scale = Math.min(1, PICTURE_MAX_SIDE / Math.max(image.width, image.height));
        const canvas = document.createElement("canvas");
        canvas.width = Math.round(image.width * scale);
        canvas.height = Math.round(image.height * scale);
        canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
        picture = await new Promise((resolve, reject) => canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("The picture could not be converted."))), "image/jpeg", 0.92));
    }
    const url = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(new Error("The picture could not be read."));
        reader.readAsDataURL(picture);
    });
    return { faceImageBase64: url.slice(url.indexOf(",") + 1), faceImageType: picture.type };
}
function field(form, title, control) {
    const label = element("label", "anam-field", title);
    label.append(control);
    form.append(label);
    return control;
}
function textBox(tag, value = "", placeholder = "") {
    const box = document.createElement(tag);
    box.value = value;
    box.placeholder = placeholder;
    return box;
}
function checkBox(checked) {
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = checked;
    return box;
}
function choice(options, value = "") {
    const select = document.createElement("select");
    setOptions(select, options, value);
    return select;
}
function setOptions(select, options, value) {
    select.replaceChildren(...options.map(([key, text]) => new Option(text, key, false, key === value)));
}
function voiceField(form, voiceId, voices) {
    const known = [["", "Default voice"]];
    if (voiceId)
        known.push([voiceId, `Current voice (${voiceId.slice(0, 8)})`]);
    const search = field(form, "Find a voice", textBox("input", "", "For example: warm, British, Finnish"));
    const select = field(form, "Voice", choice(known, voiceId));
    const sample = element("a", "anam-sample", "Listen to this voice");
    sample.target = "_blank";
    sample.rel = "noreferrer";
    const samples = new Map();
    const showSample = () => {
        const url = samples.get(select.value);
        sample.hidden = !url;
        if (url)
            sample.href = url;
    };
    const note = element("div", "anam-note");
    search.onchange = async () => {
        note.textContent = "Searching…";
        try {
            const found = await voices(search.value.trim());
            for (const { id, sampleUrl } of found)
                if (sampleUrl?.startsWith("https://"))
                    samples.set(id, sampleUrl);
            const fresh = found.filter(({ id }) => id !== voiceId).map(({ id, name }) => [id, name]);
            setOptions(select, [...known, ...fresh], select.value);
            note.textContent = `${found.length} voices found.`;
        }
        catch (error) {
            note.textContent = messageOf(error);
        }
        showSample();
    };
    select.onchange = showSample;
    showSample();
    form.append(sample, note);
    return select;
}
function agentField(form, agentIds, current) {
    const options = agentIds.map((id) => [id, id]);
    if (current && !agentIds.includes(current))
        options.push([current, `${current} (does not exist in OpenClaw)`]);
    return field(form, "Agent that answers", choice(options, current));
}
function personaForm(api, agentIds, persona, done) {
    const form = element("form", "anam-form");
    form.append(element("h2", "", persona ? `Edit ${persona.label}` : "New persona"));
    const label = field(form, "Name", textBox("input", persona?.label));
    label.required = true;
    const picture = field(form, "Picture (square, at least 1152 × 1152)", document.createElement("input"));
    picture.type = "file";
    picture.accept = "image/*";
    form.append(element("div", "anam-note", FACE_STATES[persona?.faceState ?? "stock"] ?? ""));
    const voice = voiceField(form, persona?.voiceId, api.voices);
    const style = field(form, "Style", choice([["", "My own notes"], ...STYLES.map((name) => [name, name])], persona?.presetStyle));
    const speaking = field(form, "How they speak", textBox("textarea", persona?.directorNotes, "Warm, composed, looks at the camera"));
    const listening = field(form, "How they listen", textBox("textarea", persona?.idleNotes, "Attentive, nods slowly"));
    const strength = field(form, "Strength of the style, 0 to 1 (empty: automatic)", textBox("input", persona?.expressivity?.toString()));
    Object.assign(strength, { type: "number", min: "0", max: "1", step: "0.1" });
    const agent = agentField(form, agentIds, persona?.agentId);
    const enabled = field(form, "Show in the list", checkBox(persona?.enabled ?? true));
    const locked = field(form, "Locked: the agent may not change it", checkBox(persona?.locked ?? false));
    // Anam refuses a preset style together with notes.
    const onStyle = () => { speaking.disabled = listening.disabled = style.value !== ""; };
    style.onchange = onStyle;
    onStyle();
    const note = element("div", "anam-note");
    note.setAttribute("role", "alert");
    const save = button("anam-save", "Save");
    save.type = "submit";
    const cancel = button("", "Cancel");
    cancel.onclick = () => done();
    const actions = element("div", "anam-controls");
    actions.append(save, cancel);
    form.append(note, actions);
    form.onsubmit = async (event) => {
        event.preventDefault();
        save.disabled = true;
        note.textContent = "Saving…";
        const notes = (box) => (box.disabled ? null : box.value.trim() || null);
        try {
            const file = picture.files?.[0];
            done(await api.save({
                id: persona?.id ?? personaIdFrom(label.value),
                create: !persona,
                fields: {
                    label: label.value.trim(),
                    agentId: agent.value,
                    voiceId: voice.value || null,
                    presetStyle: style.value || null,
                    directorNotes: notes(speaking),
                    idleNotes: notes(listening),
                    expressivity: strength.value === "" ? null : Number(strength.value),
                    enabled: enabled.checked,
                    locked: locked.checked,
                    ...(file ? await readPicture(file) : {}),
                },
            }));
        }
        catch (error) {
            note.textContent = messageOf(error);
            save.disabled = false;
        }
    };
    return form;
}
/** The row of personas with its edit and new buttons, and the form they open. */
export function createPersonaPicker(deps) {
    let personas = [];
    let agentIds = [];
    let problem = "The personas are still loading.";
    let chosen = lastPersona();
    let inCall = false;
    let form;
    const choose = async (persona) => {
        chosen = persona;
        const { id, label, agentId } = persona;
        localStorage.setItem(LAST_PERSONA, JSON.stringify({ id, label, agentId }));
        draw();
        try {
            agentIds = await deps.api.agentIds();
        }
        catch (error) {
            return deps.onUnusable(messageOf(error));
        }
        if (chosen !== persona)
            return;
        if (agentIds.includes(agentId))
            deps.onChoose(persona);
        else
            deps.onUnusable(`${label} is answered by the agent "${agentId}", and OpenClaw has no such agent. Create that agent, or choose another one with ⚙.`);
    };
    const closeForm = () => {
        form?.remove();
        form = undefined;
    };
    const openForm = (persona) => {
        closeForm();
        form = problem === undefined
            ? personaForm(deps.api, agentIds, persona, (saved) => {
                closeForm();
                if (!saved)
                    return;
                // Also when it was chosen before: a token held ahead has the old face and voice.
                void choose(saved);
                void load();
            })
            : problemNote(problem, closeForm);
        deps.stage.append(form);
    };
    const draw = () => {
        const chips = personas.filter(({ enabled }) => enabled).map((persona) => {
            const chip = button("", persona.label);
            chip.setAttribute("aria-pressed", String(persona.id === chosen?.id));
            chip.onclick = () => choose(persona);
            return chip;
        });
        const edit = button("", "⚙", "Edit this persona");
        edit.onclick = () => openForm(personas.find(({ id }) => id === chosen?.id));
        const add = button("", "＋", "New persona");
        add.onclick = () => openForm();
        const controls = [...chips, edit, add];
        for (const control of controls)
            control.disabled = inCall;
        deps.row.replaceChildren(...controls);
    };
    const load = async () => {
        try {
            ({ personas } = await deps.api.list());
            problem = undefined;
        }
        catch (error) {
            problem = `The personas could not be loaded: ${messageOf(error)}`;
            if (!chosen)
                deps.onUnusable(problem);
            return draw();
        }
        draw();
        if (inCall)
            return;
        const usable = personas.filter(({ enabled }) => enabled);
        const current = usable.find(({ id }) => id === chosen?.id);
        if (current && current.label === chosen?.label && current.agentId === chosen.agentId)
            return;
        const next = current ?? usable.find(({ id }) => id === deps.chatAgent) ?? usable.find(({ agentId }) => agentId === deps.chatAgent) ?? usable[0];
        if (next)
            void choose(next);
        else
            deps.onUnusable("There is no persona to call. Create one with ＋.");
    };
    return {
        /** The last persona at once, so that a call need not wait for the list. */
        start() {
            if (chosen)
                void choose(chosen);
            else
                draw();
            void load();
        },
        setInCall(active) {
            inCall = active;
            if (active)
                closeForm();
            draw();
        },
    };
}
function problemNote(problem, close) {
    const note = element("div", "anam-form");
    const back = button("", "Close");
    back.onclick = close;
    note.append(element("h2", "", "Personas cannot be edited now"), element("div", "anam-note", problem), back);
    return note;
}
