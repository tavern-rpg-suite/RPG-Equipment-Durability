import { getContext, extension_settings } from '../../../extensions.js';
import { eventSource, event_types, saveChatDebounced, saveSettingsDebounced, saveSettings as stSaveSettings, setExtensionPrompt, extension_prompt_roles, characters } from '../../../../script.js';
import './suite-core.js';   // the suite's shared core: one seal for the floating buttons, the request queue, one "when and where"

const MODULE_NAME = 'rpg_equipment';
const PROMPT_KEY = 'rpg_equipment_injection';
const SLOTS = ['head', 'top', 'bottom', 'boots', 'accessory', 'weapon'];
// ── Grade 1..4: multiplies a piece's base attack/armor, and drives its glow ──
const GRADE_MAX = 4;
const GRADE_MULT = { 1: 1, 2: 1.4, 3: 1.9, 4: 2.6 };           // stat multiplier per grade
const GRADE_COLOR = { 1: '#9e9e9e', 2: '#4f83cc', 3: '#8a5cc4', 4: '#d9a441' }; // grey / blue / purple / gold
function clampGrade(g) { g = parseInt(g); return (g >= 1 && g <= GRADE_MAX) ? g : 1; }
function gradeMult(g) { return GRADE_MULT[clampGrade(g)] || 1; }
// weighted random grade for gear that arrives in the world: legendary ~3%
function rollGrade() { const r = Math.random() * 100; if (r < 3) return 4; if (r < 15) return 3; if (r < 45) return 2; return 1; }
// new gear entering the world starts broken (dur 0) if the option is on — respects an item that's explicitly not broken only when the option is off
function startState(itBroken) { if (settings.startBroken) return { dur: 0, broken: true }; return { dur: 100, broken: !!itBroken }; }
// ── hard type→slot rules: an accessory can't go on the torso, a weapon can't be a hat, food can't be worn ──
const NON_EQUIP_TYPES = ['food', 'consumable', 'material'];
// Only block what's clearly wrong; let clothing/armour/misc/unknown into body slots (fine cases go to the AI check).
function slotTypeOk(slot, type) {
    if (!type) return true;
    type = String(type).toLowerCase();
    if (NON_EQUIP_TYPES.includes(type)) return false;   // food/potions/materials are never worn
    if (slot === 'weapon') return type === 'weapon';    // the weapon slot takes weapons only
    if (type === 'weapon') return false;                // a weapon can't go in a body/accessory slot
    if (slot === 'accessory') return true;              // the accessory slot takes accessory/misc/jewellery/etc
    if (type === 'accessory') return false;             // accessories don't go on the body (head/top/bottom/boots)
    return true;                                        // clothing / armour / misc / unknown → fine on the body
}
const SLOT_ICONS = { head: 'fa-hat-cowboy', top: 'fa-shirt', bottom: 'fa-person', boots: 'fa-shoe-prints', accessory: 'fa-gem', weapon: 'fa-khanda' };
// base stats a fresh item in each slot is worth; armor mitigates damage, weapon adds attack.
const SLOT_BASE_ARMOR = { head: 3, top: 6, bottom: 4, boots: 3, accessory: 1, weapon: 0 };
const SLOT_BASE_ATTACK = { weapon: 8 };

const defaultSettings = {
    enabled: false,
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: '',
    model: 'google/gemma-4-31b-it',
    temperature: 0.8,
    strictJson: true,
    language: 'en',
    decayEvery: 6,
    decayAmount: 12,
    startBroken: true,
    patchChance: 35,
    patchWear: 5,
    patchLimit: 3,
    affectHp: true,
    injectStats: true,
    autoWear: false,
    injectDepth: 1,
    inChat: false,          // off: the note goes to the top of the prompt, as always; on: into the chat at the depth (a local model then re-reads only the end)
    aiCheckEquip: true,
    trialOutfit: false,     // on: a dungeon of the Map puts the combat outfit on, and the old one back after
    outfitNote: false,      // on: changing outfits writes a short line into the chat
    chatStates: {},
    chatStamps: {}   // chatId -> last-used timestamp, lets stale states be pruned
};

// Per-chat gear states used to live in settings forever, bloating settings.json.
// States untouched for STATE_TTL days are dropped; they remain recoverable from
// the rpg_equipment_checkpoint backup written into the chat itself.
const STATE_TTL_MS = 60 * 24 * 60 * 60 * 1000; // 60 days
function pruneOldStates() {
    const now = Date.now();
    let changed = false;
    for (const id of Object.keys(settings.chatStates)) {
        if (!settings.chatStamps[id]) { settings.chatStamps[id] = now; changed = true; continue; } // migrate
        if (now - settings.chatStamps[id] > STATE_TTL_MS) {
            delete settings.chatStates[id];
            delete settings.chatStamps[id];
            changed = true;
        }
    }
    for (const id of Object.keys(settings.chatStamps)) {
        if (!settings.chatStates[id]) { delete settings.chatStamps[id]; changed = true; }
    }
    if (changed) saveSettings(false);
}

let settings = {};
let state = null;
let editMode = false;
let pendingSlot = null;
let detailSlot = null;
let turnEpoch = 0;          // bumped whenever the state is moved by a swipe; a wear analysis of an older variant then drops its result
let turnInFlight = null;    // { id, key } of the variant being analysed now
let turnMsgRef = null;      // the chat message state.turn belongs to (by object, so deleting an EARLIER message is told apart)
let turnPending = false;    // a swipe asked for a new variant; if the generation stops, the old one's result comes back

function genId() { return Math.random().toString(36).substr(2, 9); }

// Junk instead of a string from the model (-1, bare numbers, "null") must never
// become an equipped item's name. A real name must contain at least one letter.
function aiName(x, fallback = null, maxLen = 60) {
    const s = String(x == null ? '' : x).trim();
    if (s.length < 2 || !/\p{L}/u.test(s)) return fallback;
    if (/^(null|undefined|n\/?a|none|нет|-?\d+)$/i.test(s)) return fallback;
    return s.slice(0, maxLen);
}

function escapeHtml(x) {
    return String(x ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
/* What small local models get wrong in a JSON answer, put right before it is read:
   quotes inside a text, line breaks inside a text, // comments, a missing comma.
   Only the punctuation is touched, never the words. Shared by both engines. */
function repairModelJson(src) {
    const t0 = String(src || '');
    let out = '', inS = false, q = '"', isKey = false, k = 0;
    const stack = [];   // the open { and [ around
    const nextSolid = j => { while (j < t0.length && /\s/.test(t0[j])) j++; return j; };
    for (; k < t0.length; k++) {
        const c = t0[k];
        if (inS) {
            if (c === '\\') { if (t0[k + 1] === "'") out += "'"; else out += c + (t0[k + 1] ?? ''); k++; continue; }
            if (c === '"' && q === "'") { out += '\\"'; continue; }                 // 'say "no"' -> "say \"no\""
            if (isKey && (c === ':' || c === '\n')) { inS = false; out += '"' + (c === ':' ? ':' : '\n'); continue; }   // "fatigue: 5  -> "fatigue": 5
            if (c === q) {
                const j = nextSolid(k + 1), d = t0[j];
                // a real closing quote is followed by , : } ] or the end; a quote then a new line then "..." is a missing comma
                const after = d === ',' || d === ':' ? t0[nextSolid(j + 1)] : '';
                const ends = j >= t0.length || '}]'.includes(d)
                    || (d === ',' && (after === undefined || '"\'{[}]/'.includes(after)))           // "...", "next"  — not  "a "ghost", it walks"
                    || (d === ':' && (after === undefined || /["'{\[\d\-tfn]/.test(after)))
                    || (d === '"' && /[\r\n]/.test(t0.slice(k + 1, j)));
                if (ends) { inS = false; out += '"'; }
                else out += q === '"' ? '\\"' : "'";
                continue;
            }
            if (c === '\n') { out += '\\n'; continue; }
            if (c === '\r') continue;
            if (c === '\t') { out += ' '; continue; }
            out += c; continue;
        }
        if (c === '/' && t0[k + 1] === '/') { while (k < t0.length && t0[k] !== '\n') k++; out += '\n'; continue; }
        if (c === '/' && t0[k + 1] === '*') { const e = t0.indexOf('*/', k + 2); k = e < 0 ? t0.length : e + 1; continue; }
        if (c === '"' || c === "'") {
            // "a" "b", } {, ] [, 5 "b" with no comma between them
            const prev = out.replace(/\s+$/, '').slice(-1);
            // a name in an object (not a value, not an item of a list): "fatigue: 5 lost its closing quote
            q = c; isKey = stack[stack.length - 1] === '{' && prev !== ':';
            if (prev && /["}\]\w]/.test(prev) && /\s$/.test(out)) out = out.replace(/\s+$/, '') + ',' + out.match(/\s+$/)[0];   // after a text, an object, a list, a number or true/false/null
            inS = true; out += '"'; continue;
        }
        if (c === '}' || c === ']') stack.pop();
        if (c === '{' || c === '[') {
            stack.push(c);
            const prev = out.replace(/\s+$/, '').slice(-1);
            if (prev && '"}]'.includes(prev)) out = out.replace(/\s+$/, '') + ',' + (out.match(/\s+$/) || [''])[0];
        }
        out += c;
    }
    return out;
}
// the answer of a model: the text, or (a thinking model) its reasoning, or (a completion server) "text"
function modelAnswerText(data) {
    const c0 = (data && data.choices && data.choices[0]) || {};
    const m = c0.message || {};
    return String(m.content || c0.text || m.reasoning_content || m.reasoning || '').trim();
}

// the JSON of an answer, read leniently: fences, a stray trailing comma, curly quotes, then the full repair
function looseJson(content) {
    let x = String(content || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
    const m = x.match(/\{[\s\S]*\}/);
    x = m ? m[0] : x;
    try { return JSON.parse(x); } catch (e) { /* tidy and try again */ }
    try { return JSON.parse(x.replace(/,\s*([}\]])/g, '$1').replace(/[“”]/g, '"')); } catch (e) { /* the punctuation of a local model */ }
    return JSON.parse(repairModelJson(x).replace(/,\s*([}\]])/g, '$1'));
}
function genLang() { return settings.language === 'ru' ? 'Russian' : 'English'; }

const I18N = {
    en: {
        btn_title: 'Outfit & Gear', panel_title: 'Outfit & Gear',
        slot_head: 'Head', slot_top: 'Top', slot_bottom: 'Bottom', slot_boots: 'Boots', slot_accessory: 'Accessory', slot_weapon: 'Weapon',
        empty: '(empty)', detail_hint: 'Tap a slot to manage it.', equip: 'Equip', empty_hint: 'Equip from your backpack — or turn on Edit mode to add one by hand.', close: 'Close',
        case_no: 'CASE №', case_code: '07-SV', unequip_noinv: 'Turn on the inventory module: without the backpack there is nowhere to put it.', patch_full: 'Nothing to patch: the piece is whole.', stamp_1: 'PROPERTY', stamp_2: 'INVENTORY', memo_lbl: 'FROM THE CASE FILES', subject_default: 'SUBJECT',
        dossier_hint_k: 'EVIDENCE', dossier_hint_n: 'Pick an exhibit', slot_empty_title: 'Slot not filled', slot_empty_desc: 'Nothing logged in this category yet. Pick an item and a new photo joins the file.', gm_actions: 'EDIT THE FILE',
        from_backpack: 'Wear from backpack:', pick_item: '— pick an item —', or_new: '— or add a new item —',
        unequip: 'Unequip → backpack', discard: 'Discard',
        toast_unequipped: 'Moved to backpack: {name}.', toast_discarded: 'Item discarded.',
        set_aicheck: 'AI-check what you put on', set_trialoutfit: 'A dungeon puts the combat outfit on (and the previous one back after)', set_outfitnote: 'Write outfit changes into the chat', cn_outfit: '*{user} changes into the “{name}” outfit.*',  toast_checking: 'Checking the fit...', toast_wrong_slot: "{name} can't go in the {slot} slot: {reason}", wrong_type_reason: 'wrong kind of item for that slot', save: 'Save', cancel: 'Cancel',
        name_ph: 'Item name', desc_ph: 'Short description (optional)', max_ph: 'Max', dur_ph: 'Durability',
        patch: 'Patch', repair: 'Repair', remove: 'Remove',
        edit_mode: 'Edit mode', auto_outfit: 'Outfit from my description',
        state_good: 'good', state_worn: 'worn', state_tattered: 'tattered', state_broken: 'BROKEN',
        inject_wearing: "{{user}}'s current outfit", inject_see: '{{char}} can see this',
        toast_restored: 'Equipment restored from the chat backup.',
        toast_equipped: 'Equipped: {name}', toast_removed: 'Slot cleared.',
        toast_patch_ok: 'Field patch held! +{n} durability.', toast_patch_fail: 'The patch did not hold.',
        toast_patch_none: "This piece is too frayed for another field patch — it needs a proper repair.", patch_left: '{n} patch(es) left.',
        toast_repaired: 'Repaired: {name}.', toast_broke: '{name} broke!',
        repair_with: 'Repair with an item:', pick_material: '— pick a material —', do_repair: 'Use item to repair',
        no_inv_repair: 'Enable the inventory module to repair with items.', no_materials: 'Your backpack is empty.',
        rep_checking: 'Trying to mend it...', rep_rejected: "Can't fix it with {item}: {reason}",
        rep_ok: 'Mended {gear} with {item} (+{n}%). {reason}', rep_poor: 'A rough fix with {item} (+{n}%). {reason}',
        rep_used_up: '{item} is used up.', rep_left: '{item}: {n}% left.', rep_err: 'Repair failed — check URL / key / model.',
        stat_armor: 'Armor', stat_attack: 'Attack', grade_1: 'Worn', grade_2: 'Honed', grade_3: 'Fine', grade_4: 'Legendary',
        inject_defense: 'Armor rating ~{def}', inject_weapon: 'wielding {name} (attack {atk})', inject_unarmed: 'unarmed',
        toast_outfit_gen: 'AI is putting together an outfit...', toast_outfit_done: 'Outfit generated!', toast_outfit_moved: 'To the backpack: {list}.', discard_sure: 'Discard for good?', set_day: 'Everyday', set_fight: 'Combat', set_sleep: 'Sleep', set_new: 'Outfit {n}', set_add: 'New outfit', set_worn: 'Now wearing: {name}.', set_lbl: 'OUTFIT', set_rename: 'Outfit name', set_del: 'Delete outfit', set_del_sure: 'Delete for good?', set_deleted: 'Outfit deleted.', set_del_noinv: 'This outfit still has things on it, and without the inventory module there is nowhere to put them.', set_max: 'Six outfits at most.',
        toast_outfit_err: 'Could not generate an outfit — check URL / key / model.', toast_outfit_nodesc: 'No persona description found — fill your Persona description first.', toast_gradedrop: 'The grade dropped a tier.',
        toast_need_name: 'Enter an item name.',
        set_title: 'RPG Equipment (Outfit & Durability)', set_enable: 'Enable Equipment',
        set_api: 'API Settings', set_logic: 'Durability',
        set_decay_every: 'Durability drops every (messages):', set_decay_amount: 'Durability lost each time:',
        set_patch: 'Field-patch success chance (%):', set_depth: 'Context injection depth:', set_inchat: 'Insert in chat', set_depth_off: 'Works with "Insert in chat"',
        set_patchwear: 'Max durability lost per field-patch:', set_patchlimit: 'Field patches per item (successful):', set_affecthp: 'Armor reduces incoming damage (HP)', set_injectstats: 'Add armor/weapon stats to the prompt', set_autowear: 'AI wears gear from the story (damages the item the scene hits)', set_startbroken: 'New gear starts broken (needs repair)', wear_changed: 'Wear:',
        set_lang: 'Language:', set_url: 'URL', set_key: 'API Key', set_model: 'Model'
    },
    ru: {
        btn_title: 'Экипировка', panel_title: 'Экипировка',
        slot_head: 'Голова', slot_top: 'Верх', slot_bottom: 'Низ', slot_boots: 'Обувь', slot_accessory: 'Аксессуар', slot_weapon: 'Оружие',
        empty: '(пусто)', detail_hint: 'Нажми на слот, чтобы управлять им.', equip: 'Надеть', empty_hint: 'Надевай из рюкзака — или включи режим редактирования, чтобы добавить вручную.', close: 'Закрыть',
        case_no: 'ДЕЛО №', case_code: '07-СВ', unequip_noinv: 'Включи модуль инвентаря: без рюкзака снятую вещь некуда положить.', patch_full: 'Латать нечего: вещь целая.', stamp_1: 'ОПИСЬ', stamp_2: 'ИМУЩЕСТВА', memo_lbl: 'ПО МАТЕРИАЛАМ ДЕЛА', subject_default: 'СУБЪЕКТ',
        dossier_hint_k: 'УЛИКА', dossier_hint_n: 'Выбери улику', slot_empty_title: 'Слот не заполнен', slot_empty_desc: 'По этой категории в опись ничего не занесено. Подбери предмет — и в дело добавится новая фотография.', gm_actions: 'ПРАВКА ДЕЛА',
        from_backpack: 'Надеть из рюкзака:', pick_item: '— выбери предмет —', or_new: '— или добавить новый —',
        unequip: 'Снять → в рюкзак', discard: 'Выбросить',
        toast_unequipped: 'В рюкзак: {name}.', toast_discarded: 'Предмет выброшен.',
        set_aicheck: 'Проверять надевание через ИИ', set_trialoutfit: 'Данж сам надевает боевой комплект (и возвращает прежний после)', set_outfitnote: 'Писать смену комплекта в чат', cn_outfit: '*{user} переодевается: комплект «{name}».*',  toast_checking: 'Проверяю, подходит ли...', toast_wrong_slot: 'Нельзя надеть «{name}» в слот «{slot}»: {reason}', wrong_type_reason: 'не тот тип предмета для этого слота', save: 'Сохранить', cancel: 'Отмена',
        name_ph: 'Название', desc_ph: 'Краткое описание (необязательно)', max_ph: 'Макс', dur_ph: 'Прочность',
        patch: 'Заплатка', repair: 'Починить', remove: 'Снять',
        edit_mode: 'Режим редактирования', auto_outfit: 'Наряд из моего описания',
        state_good: 'целое', state_worn: 'потёртое', state_tattered: 'ветхое', state_broken: 'СЛОМАНО',
        inject_wearing: 'Текущий наряд {{user}}', inject_see: '{{char}} это видит',
        toast_restored: 'Экипировка восстановлена из резервной копии чата.',
        toast_equipped: 'Надето: {name}', toast_removed: 'Слот очищен.',
        toast_patch_ok: 'Заплатка держится! +{n} прочности.', toast_patch_fail: 'Заплатка не удержалась.',
        toast_patch_none: 'Вещь слишком истрепалась для новой заплатки — нужен полноценный ремонт.', patch_left: 'Осталось заплаток: {n}.',
        toast_repaired: 'Починено: {name}.', toast_broke: '{name} сломалось!',
        repair_with: 'Починить предметом:', pick_material: '— выбери материал —', do_repair: 'Чинить предметом',
        no_inv_repair: 'Включи модуль инвентаря, чтобы чинить предметами.', no_materials: 'Рюкзак пуст.',
        rep_checking: 'Пробую починить...', rep_rejected: 'Нельзя починить с помощью «{item}»: {reason}',
        rep_ok: 'Починено: {gear} с помощью «{item}» (+{n}%). {reason}', rep_poor: 'Кое-как залатано с помощью «{item}» (+{n}%). {reason}',
        rep_used_up: '«{item}» израсходован.', rep_left: '«{item}»: осталось {n}%.', rep_err: 'Починка не удалась — проверь URL / ключ / модель.',
        stat_armor: 'Броня', stat_attack: 'Урон', grade_1: 'Грубое', grade_2: 'Заточенное', grade_3: 'Тонкой работы', grade_4: 'Легендарное',
        inject_defense: 'Защита ~{def}', inject_weapon: 'в руках {name} (урон {atk})', inject_unarmed: 'без оружия',
        toast_outfit_gen: 'ИИ подбирает наряд...', toast_outfit_done: 'Наряд подобран!', toast_outfit_moved: 'В рюкзак: {list}.', discard_sure: 'Выбросить насовсем?', set_day: 'Повседневное', set_fight: 'Бой', set_sleep: 'Сон', set_new: 'Комплект {n}', set_add: 'Новый комплект', set_worn: 'Надет комплект: {name}.', set_lbl: 'КОМПЛЕКТ', set_rename: 'Название комплекта', set_del: 'Удалить комплект', set_del_sure: 'Удалить насовсем?', set_deleted: 'Комплект удалён.', set_del_noinv: 'В этом комплекте ещё есть вещи, а без модуля инвентаря их некуда убрать.', set_max: 'Не больше шести комплектов.',
        toast_outfit_err: 'Не удалось подобрать наряд — проверь URL / ключ / модель.', toast_outfit_nodesc: 'Нет описания персоны — сначала заполни описание своей Персоны.', toast_gradedrop: 'Грейд упал на ступень.',
        toast_need_name: 'Введите название предмета.',
        set_title: 'RPG Equipment (экипировка и прочность)', set_enable: 'Включить экипировку',
        set_api: 'Настройки API', set_logic: 'Прочность',
        set_decay_every: 'Прочность падает каждые (сообщений):', set_decay_amount: 'Сколько прочности теряется за раз:',
        set_patch: 'Шанс успеха заплатки (%):', set_depth: 'Глубина вставки в контекст:', set_inchat: 'Вставлять в чат', set_depth_off: 'Работает с «Вставлять в чат»',
        set_patchwear: 'Потеря макс. прочности за заплатку:', set_patchlimit: 'Заплаток на вещь (удачных):', set_affecthp: 'Броня снижает входящий урон (HP)', set_injectstats: 'Добавлять статы брони/оружия в подсказку', set_autowear: 'ИИ изнашивает экипировку по сюжету (снимает с той вещи, что задело)', set_startbroken: 'Новая экипировка появляется сломанной (нужен ремонт)', wear_changed: 'Износ:',
        set_lang: 'Язык:', set_url: 'URL', set_key: 'API-ключ', set_model: 'Модель'
    }
};
/* Names are escaped before they go into a notification, but toastr shows them as
   text — so an apostrophe arrived as "&#39;" and stayed that way. Escaping is still
   right for anything that lands in the panel's markup; this decodes on the way out. */
function unesc(v) {
    return String(v ?? '')
        .replace(/&#0?39;/g, "'").replace(/&apos;/g, "'")
        .replace(/&quot;/g, '"')
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/&#x2F;/gi, '/')
        .replace(/&amp;/g, '&');   // last, or the ampersands of the others come back
}

(function () {
    if (!window.toastr || window.toastr.__eqUnesc) return;
    ['success', 'info', 'warning', 'error'].forEach(k => {
        const orig = toastr[k];
        if (typeof orig !== 'function') return;
        toastr[k] = function (msg, title, opts) {
            return orig.call(toastr, unesc(msg), title === undefined ? title : unesc(title), opts);
        };
    });
    window.toastr.__eqUnesc = true;
})();

function t(key, vars) {
    const lang = settings.language === 'ru' ? 'ru' : 'en';
    let str = (I18N[lang] && I18N[lang][key] !== undefined) ? I18N[lang][key] : (I18N.en[key] !== undefined ? I18N.en[key] : key);
    if (vars) for (const k in vars) str = str.split('{' + k + '}').join(vars[k]);
    // {{user}} and {{char}} are deliberately left alone: they only appear in the
    // prompt injections, and SillyTavern substitutes those itself when it assembles
    // the prompt. Replacing them here as well would be doing the same work twice.
    return str;
}

function loadSettings() {
    if (!extension_settings[MODULE_NAME]) extension_settings[MODULE_NAME] = {};
    settings = Object.assign({}, defaultSettings, extension_settings[MODULE_NAME]);
    if (!settings.chatStates) settings.chatStates = {};
    if (!settings.chatStamps) settings.chatStamps = {};
    // heal NaN/garbage that an empty number input could have saved
    if (!Number.isFinite(settings.injectDepth)) settings.injectDepth = defaultSettings.injectDepth;
}
function saveSettings(immediate = true) {
    extension_settings[MODULE_NAME] = settings;
    // Discrete changes (equip, sharpen, patch…) flush to disk right away so a quick page reload can't
    // lose them (the debounced save can be ~1s late and get dropped on refresh). Frequent per-message
    // wear passes immediate=false to stay debounced and avoid hammering the server.
    if (immediate && typeof stSaveSettings === 'function') {
        try { const p = stSaveSettings(); if (p && typeof p.catch === 'function') p.catch(() => { }); return; }
        catch (e) { /* fall back to debounced below */ }
    }
    if (typeof saveSettingsDebounced === 'function') saveSettingsDebounced();
}

function freshState() {
    const s = { slots: { head: null, top: null, bottom: null, boots: null, accessory: null, weapon: null }, msgCount: 0 };
    normalizeSets(s);   // a new chat starts with the three outfits, everyday on
    return s;
}
// ---- chat ownership: this state belongs to one chat and is never written into another ----
let currentChatId = null;   // chat the in-memory `state` belongs to
let pendingChatId = null;   // id reported by CHAT_CHANGED, before the state is (re)loaded
let stateReady = false;     // false while switching chats; saving is blocked

function cloneState(s) { try { return JSON.parse(JSON.stringify(s)); } catch (e) { return freshState(); } }
function normalizeState(s) {
    if (!s || typeof s !== 'object') return freshState();
    if (!s.slots) s.slots = freshState().slots;
    for (const sl of SLOTS) if (!(sl in s.slots)) s.slots[sl] = null;
    if (typeof s.msgCount !== 'number') s.msgCount = 0;
    // hardening: any stat-bearing piece keeps a concrete valid grade in storage (never blank/undefined)
    for (const sl of SLOTS) { const it = s.slots[sl]; if (it && (it.attack || it.armor)) it.grade = clampGrade(it.grade); }
    normalizeSets(s);
    return s;
}

/* ---- OUTFITS ----
   Several sets of clothes: everyday, combat, sleep and the player's own. The set being
   worn keeps its things in state.slots exactly as before, so wear, repair, armour, the
   prompt note and the bridge all keep working on what is actually on; the others wait
   in state.wardrobe, untouched by wear, until they are put on. */
const SET_COLORS = ['teal', 'wine', 'violet', 'amber', 'navy', 'green'];
const SET_MAX = 6;
function emptySlots() { return { head: null, top: null, bottom: null, boots: null, accessory: null, weapon: null }; }
function normalizeSets(s) {
    if (!Array.isArray(s.sets) || !s.sets.length) {
        s.sets = [{ id: 'day', key: 'set_day', kind: 'day', color: 'teal' }, { id: 'fight', key: 'set_fight', kind: 'fight', color: 'wine' }, { id: 'sleep', key: 'set_sleep', kind: 'sleep', color: 'violet' }];
        s.activeSet = 'day';
    }
    s.sets = s.sets.filter(x => x && typeof x.id === 'string' && x.id !== '__proto__' && x.id !== 'constructor' && x.id !== 'prototype').slice(0, SET_MAX);
    s.sets.forEach(x => { if (!SET_COLORS.includes(x.color)) x.color = 'amber'; if (x.name != null) x.name = String(x.name).slice(0, 24); });
    if (!s.sets.some(x => x.id === s.activeSet)) s.activeSet = s.sets[0].id;
    if (!s.wardrobe || typeof s.wardrobe !== 'object' || Array.isArray(s.wardrobe)) s.wardrobe = {};
    for (const k of Object.keys(s.wardrobe)) if (!s.sets.some(x => x.id === k) || k === s.activeSet) delete s.wardrobe[k];
    for (const x of s.sets) if (x.id !== s.activeSet) { const w = s.wardrobe[x.id] || (s.wardrobe[x.id] = emptySlots()); for (const sl of SLOTS) if (!(sl in w)) w[sl] = null; }
}
function setName(x) { return x ? (x.name || t(x.key || 'set_day')) : ''; }
function activeSetObj() { return state && state.sets ? state.sets.find(x => x.id === state.activeSet) : null; }
function setItems(slots) { return SLOTS.map(sl => slots && slots[sl]).filter(Boolean); }
function wearSet(id, why) {
    if (!state || id === state.activeSet || !state.sets.some(x => x.id === id)) return;
    if (why !== 'trial') state.preTrialSet = null;   // changed by hand: the dungeon will not change it back
    for (const sl of SLOTS) dropWornBuff(sl);                              // what came off takes its "while worn" effects along
    state.wardrobe[state.activeSet] = state.slots;
    state.slots = state.wardrobe[id] || emptySlots();
    delete state.wardrobe[id];
    state.activeSet = id;
    for (const sl of SLOTS) { const it = state.slots[sl]; if (it && it.buff && it.buff.name) applyWornBuff(sl, it.buff); }
    detailSlot = null; pendingSlot = null;
    saveState(); renderPanel(); buildInjection();
    toastr.info(t('set_worn', { name: escapeHtml(setName(activeSetObj())) }));
    if (settings.outfitNote) outfitNote(setName(activeSetObj()));
}
// a short line in the chat, so the story sees the change (the same kind of note Vendors writes)
function outfitNote(name) {
    try {
        const ctx = getContext(); if (!ctx.chat) return;
        const msg = { name: ctx.name1 || 'You', is_user: true, is_system: false, send_date: (typeof ctx.getMessageTimeStamp === 'function') ? ctx.getMessageTimeStamp() : new Date().toISOString(), mes: t('cn_outfit', { user: ctx.name1 || '', name }), extra: {} };
        ctx.chat.push(msg);
        if (typeof ctx.addOneMessage === 'function') ctx.addOneMessage(msg);
        if (typeof ctx.saveChat === 'function') ctx.saveChat();
    } catch (e) { console.error('[Equipment] outfit note failed:', e); }
}
/* A dungeon of the Map (window.RPG.map.trialActive) begins: the combat outfit goes on,
   and the one worn before is remembered; it ends: that one comes back — unless the
   player changed clothes by hand meanwhile. Off unless the setting is on. */
function trialOutfitTick() {
    if (!settings.enabled || !settings.trialOutfit || !state || !stateReady || !state.sets) return;
    let on = null;
    try { on = window.RPG && window.RPG.map && typeof window.RPG.map.trialActive === 'function' ? window.RPG.map.trialActive() : null; } catch (e) { on = null; }
    const fight = state.sets.find(x => x.kind === 'fight');
    if (on && !state.inTrial) {
        state.inTrial = true;
        if (fight && state.activeSet !== fight.id) { state.preTrialSet = state.activeSet; wearSet(fight.id, 'trial'); }
        else saveState(false);
    } else if (!on && state.inTrial) {
        state.inTrial = false;
        const back = state.preTrialSet; state.preTrialSet = null;
        if (back && fight && state.activeSet === fight.id && state.sets.some(x => x.id === back)) wearSet(back, 'trial');
        else saveState(false);
    }
}
function addSet() {
    if (!state) return;
    if (state.sets.length >= SET_MAX) { toastr.warning(t('set_max')); return; }
    let n = state.sets.length + 1; while (state.sets.some(x => x.name === t('set_new', { n }))) n++;
    const used = state.sets.map(x => x.color);
    const id = 's' + genId();
    state.sets.push({ id, name: t('set_new', { n }), kind: 'custom', color: SET_COLORS.find(c => !used.includes(c)) || 'amber' });
    state.wardrobe[id] = emptySlots();
    wearSet(id);
}
function renameSet(id, name) {
    const x = state && state.sets.find(y => y.id === id); if (!x) return;
    const v = String(name || '').replace(/\s+/g, ' ').trim().slice(0, 24);
    if (!v || v === setName(x)) { renderPanel(); return; }
    x.name = v; saveState(); renderPanel(); buildInjection();
}
function deleteSet(id) {
    if (!state || state.sets.length <= 1) return;
    const slots = id === state.activeSet ? state.slots : state.wardrobe[id];
    const things = setItems(slots);
    const inv = invApi();
    if (things.length && !inv) { toastr.warning(t('set_del_noinv')); return; }
    // nothing is lost with an outfit: its things go to the backpack
    things.forEach(it => inv.add({ name: it.name, desc: it.desc, type: it.type, dur: it.dur, max: it.max, broken: it.broken, grade: clampGrade(it.grade), armor: it.armor, attack: it.attack, buff: it.buff, patchesLeft: it.patchesLeft }));
    if (id === state.activeSet) {
        for (const sl of SLOTS) dropWornBuff(sl);
        const next = state.sets.find(x => x.id !== id);
        state.slots = state.wardrobe[next.id] || emptySlots(); delete state.wardrobe[next.id];
        state.activeSet = next.id;
        for (const sl of SLOTS) { const it = state.slots[sl]; if (it && it.buff && it.buff.name) applyWornBuff(sl, it.buff); }
    } else delete state.wardrobe[id];
    state.sets = state.sets.filter(x => x.id !== id);
    detailSlot = null; pendingSlot = null;
    saveState(); renderPanel(); buildInjection();
    toastr.info(t('set_deleted') + (things.length ? ' ' + t('toast_outfit_moved', { list: things.map(x => escapeHtml(x.name)).join(', ') }) : ''));
}

function loadState(explicitId) {
    const chatId = explicitId || pendingChatId || getContext().chatId;
    if (!chatId) { currentChatId = null; pendingChatId = null; stateReady = false; state = freshState(); return; }
    currentChatId = chatId; pendingChatId = null; stateReady = true;
    turnMsgRef = null; turnInFlight = null; turnPending = false;
    if (!settings.chatStamps) settings.chatStamps = {};
    settings.chatStamps[chatId] = Date.now();   // touch: keeps this chat's state from being pruned

    if (settings.chatStates[chatId]) {
        state = normalizeState(settings.chatStates[chatId]);
    } else {
        // Restore from the backup kept inside the chat. This is what carries worn gear, durability
        // and grades over when a solo chat is converted to a group: the group gets a new chat id, so
        // chatStates has no entry for it, but the copied messages still carry the backup.
        // A chat holding only the greeting is a copy of nothing and is never restored into.
        const chat = getContext().chat;
        let restored = false;
        if (chat && chat.length > 1) {
            for (let i = chat.length - 1; i >= 0; i--) {
                const cp = chat[i].extra && chat[i].extra.rpg_equipment_checkpoint;
                if (cp && cp.slots && (SLOTS.some(sl => cp.slots[sl]) || (cp.wardrobe && Object.values(cp.wardrobe).some(w => w && SLOTS.some(sl => w[sl]))))) {
                    state = normalizeState(cloneState(cp));   // copy: never share objects with the chat file
                    restored = true;
                    break;
                }
            }
        }
        if (!restored) state = freshState();
        settings.chatStates[chatId] = state;
        if (restored) { saveSettings(true); toastr.success(t('toast_restored')); }
    }
    if (state.turn) { const m = (getContext().chat || [])[state.turn.id]; turnMsgRef = m && !m.is_user && !m.is_system ? m : null; }
}

function saveState(immediate = true) {
    if (!stateReady || !currentChatId) return;                 // mid-switch: do not write
    const ctx = getContext();
    if (ctx.chatId && ctx.chatId !== currentChatId) return;    // state belongs to a chat we left
    settings.chatStates[currentChatId] = state;
    if (!settings.chatStamps) settings.chatStamps = {};
    settings.chatStamps[currentChatId] = Date.now();
    saveSettings(immediate);

    // Backup inside the chat itself, as a copy. This is what survives a group conversion.
    try {
        const chat = ctx.chat;
        if (chat && chat.length > 0) {
            const lastMsg = chat[chat.length - 1];
            if (!lastMsg.extra) lastMsg.extra = {};
            lastMsg.extra.rpg_equipment_checkpoint = bareState(state);
            saveChatDebounced();
        }
    } catch (e) { console.error('[Equipment] checkpoint save failed:', e); }
}

// Ensure the state for the active chat is loaded before it is touched.
function syncChat() {
    const id = pendingChatId || getContext().chatId;
    if (!id) return;
    if (!stateReady || id !== currentChatId) loadState(id);
}
// True while the loaded state still belongs to the active chat. Guards async work.
function ownsChat(id) { return !!(stateReady && id && currentChatId === id && getContext().chatId === id); }

/* ------------------------------------------------------------
   ENDPOINT HANDLING — reaching the server only. Nothing about slots, wear,
   grades, repair or any prompt changes here.
   1. An empty key falls back to Tavern RPG Engine's. An address YOU typed always
      wins: borrowing takes only what is missing, never the URL. A local backend
      needs no key, so a placeholder is used rather than a borrowed one.
   2. OpenAI-style backends live under /v1; without it LM Studio and KoboldCpp
      reject the path outright.
   3. response_format is an OpenAI parameter. KoboldCpp turns it into a grammar
      forbidding anything but an object, and a model opening with "[" bails out
      with EOS. Local backends do not get it — the reply is parsed leniently anyway.
   ------------------------------------------------------------ */
const KEY_SOURCES = ['tavern_rpg_engine'];
function normalizeBase(url) {
    let u = String(url || '').trim().replace(/\s+/g, '');
    if (!u) return u;
    u = u.replace(/\/+$/, '');
    u = u.replace(/\/(chat\/completions|completions|images|images\/generations|embeddings)$/i, '');
    if (!/\/v\d+($|\/)/i.test(u)) u += '/v1';
    return u;
}
function isLocalEndpoint(url) {
    const u = String(url || '').toLowerCase();
    if (!u) return false;
    return /(^|\/\/)(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|host\.docker\.internal)([:/]|$)/.test(u)
        || /:(5001|5000|8080|8000|1234|11434|5002)(\/|$)/.test(u)
        || /192\.168\.|10\.\d+\.|172\.(1[6-9]|2\d|3[01])\./.test(u);
}
function wantsStrictJson(url) {
    if (settings.strictJson === false) return false;
    return !isLocalEndpoint(url);
}
function borrowedRaw() {
    for (const src of KEY_SOURCES) {
        if (src === MODULE_NAME) continue;
        try {
            const x = extension_settings[src];
            if (x && x.apiKey && x.model) return { url: x.baseUrl, key: x.apiKey, model: x.model, from: src };
        } catch (e) { /* a neighbour with broken settings must not break us */ }
    }
    return { url: '', key: '', model: '', from: null };
}
function apiConf() {
    const own = String(settings.baseUrl || '').trim();
    const ownKey = String(settings.apiKey || '').trim();
    const ownModel = String(settings.model || '').trim();
    if (own) {
        const local = isLocalEndpoint(own);
        const b = (ownKey && ownModel) ? { key: '', model: '', from: null } : borrowedRaw();
        return {
            url: own,
            key: ownKey || (local ? 'local' : b.key),
            model: ownModel || (local ? '' : b.model),
            from: ownKey ? null : (local ? null : b.from)
        };
    }
    if (ownKey && ownModel) return { url: '', key: ownKey, model: ownModel, from: null };
    const b = borrowedRaw();
    return b.key ? b : { url: '', key: ownKey, model: ownModel, from: null };
}
function apiKey() { return apiConf().key || ''; }
function apiUrl() { return normalizeBase(apiConf().url) || 'https://openrouter.ai/api/v1'; }
function apiModel() { return apiConf().model || ''; }
function borrowedFrom() { return apiConf().from; }

async function callAI(systemPrompt, userPrompt) {
    if (!apiKey()) throw new Error('API key is not set');
    const url = apiUrl() + '/chat/completions';
    for (let i = 0; i < 2; i++) {
        try {
            const res = await fetch(url, {
                method: 'POST',
                headers: { 'Authorization': `Bearer ${apiKey().trim()}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    model: apiModel(),
                    messages: [{ role: 'system', content: systemPrompt }, { role: 'user', content: userPrompt }],
                    temperature: settings.temperature,
                    ...(wantsStrictJson(url) ? { response_format: { type: 'json_object' } } : {})
                })
            });
            if (res.status === 429 && i === 0) { await new Promise(r => setTimeout(r, 2000)); continue; }
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const data = await res.json();
            return looseJson(modelAnswerText(data));
        } catch (e) { if (i === 1) throw e; }
    }
}

// ---- durability helpers ----
function stateWord(it) {
    if (it.broken || it.dur <= 0) return t('state_broken');
    const r = it.dur / (it.max || 100);
    if (r > 0.6) return t('state_good');
    if (r > 0.3) return t('state_worn');
    return t('state_tattered');
}
function durColor(it) {
    if (it.broken || it.dur <= 0) return '#9e9e9e';
    const r = it.dur / (it.max || 100);
    if (r > 0.6) return '#2e7d32';
    if (r > 0.3) return '#e0a32e';
    return '#c0392b';
}

// armor each piece still provides, scaled by how intact it is (broken = nothing) and its grade
function pieceArmor(it) {
    if (!it || it.broken || it.dur <= 0 || !it.armor) return 0;
    return Math.round(it.armor * (it.dur / (it.max || 100)) * gradeMult(it.grade));
}
function totalDefense() {
    if (!state) return 0;
    let d = 0;
    for (const s of SLOTS) if (s !== 'weapon') d += pieceArmor(state.slots[s]);
    return d;
}
function weaponInfo() {
    if (!state) return null;
    const it = state.slots.weapon;
    if (!it) return null;
    const atk = (it.broken || it.dur <= 0 || !it.attack) ? 0 : Math.round(it.attack * (it.dur / (it.max || 100)) * gradeMult(it.grade));
    return { name: it.name, atk, broken: !!it.broken || it.dur <= 0, grade: clampGrade(it.grade) };
}

// a blow in combat wears the armour that took it (called by Vitals' damage())
// when a piece shatters, it may also lose a quality tier at random
function maybeGradeDrop(it) {
    if (!it) return false;
    if (clampGrade(it.grade) > 1 && Math.random() < 0.5) { it.grade = clampGrade(it.grade) - 1; return true; }
    return false;
}
function combatWearArmor(raw) {
    if (!state) return;
    const amt = Math.min(30, Math.max(2, Math.round((Math.abs(raw) || 0) * 0.6)));
    const worn = SLOTS.filter(s => s !== 'weapon' && state.slots[s] && !state.slots[s].broken && state.slots[s].dur > 0 && (state.slots[s].armor || 0) > 0);
    if (!worn.length) return;
    const s = worn[Math.floor(Math.random() * worn.length)];
    const it = state.slots[s];
    it.dur = Math.max(0, it.dur - amt);
    if (it.dur <= 0) { it.dur = 0; it.broken = true; const dropped = maybeGradeDrop(it); toastr.warning(t('toast_broke', { name: escapeHtml(it.name) }) + (dropped ? ' ' + t('toast_gradedrop') : '')); }
    saveState(false); renderPanel(); buildInjection();
}

function decayTick(messageId) {
    if (!settings.enabled || !state) return;
    const msg = getContext().chat[messageId];
    if (!msg || msg.is_user || msg.is_system) return;
    state.msgCount = (state.msgCount || 0) + 1;
    const every = Math.max(1, settings.decayEvery || 6);
    if (state.msgCount % every !== 0) { saveState(false); return; }
    // steady baseline wear every so often; when AI narrative wear is also on, use a lighter baseline
    const base = settings.autoWear ? Math.max(1, Math.ceil((settings.decayAmount || 12) / 2)) : (settings.decayAmount || 12);
    let broke = null, dropped = false;
    for (const s of SLOTS) {
        const it = state.slots[s];
        if (!it || it.broken) continue;
        it.dur = Math.max(0, it.dur - base);
        if (it.dur <= 0) { it.broken = true; broke = it.name; if (maybeGradeDrop(it)) dropped = true; }
    }
    saveState(false);
    renderPanel();
    buildInjection();
    if (broke) toastr.warning(t('toast_broke', { name: escapeHtml(broke) }) + (dropped ? ' ' + t('toast_gradedrop') : ''));
}

// A bot turn's wear (decay tick + AI narrative wear) must apply EXACTLY ONCE — and for the variant on
// screen. Swiping, regenerating or continuing the last reply re-fires MESSAGE_RECEIVED for the same
// message. The state from just before that reply is kept (state.turn), so a new variant is worn from it
// instead of on top of the old variant's wear, and each variant's result is kept in its own swipe
// (message.extra is per swipe), so swiping back shows it again without a new request. What was done by
// hand meanwhile (a piece put on, a repair) stays. Same pattern as RPG-Vitals.
function bareState(s) { const c = cloneState(s); delete c.turn; return c; }
function mesKey(msg) {
    const m = String(msg && msg.mes || '');
    let h = 0; for (let i = 0; i < m.length; i++) h = (h * 31 + m.charCodeAt(i)) | 0;
    return `${typeof msg.swipe_id === 'number' ? msg.swipe_id : 0}:${m.length}:${h}`;
}
// What changed from `from` to `to`, laid over `cur`: a swipe moves only what the reply changed, and
// keeps what was done by hand meanwhile (a piece put on or taken off, a repair, a patch).
// Numbers move by the difference; lists of things with an id gain and lose those things; the rest takes `to`.
function rebase(cur, from, to) {
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    const copy = x => (x && typeof x === 'object') ? JSON.parse(JSON.stringify(x)) : x;
    if (same(from, to)) return cur;
    if (typeof cur === 'number' && typeof from === 'number' && typeof to === 'number') return cur + (to - from);
    const isObj = x => !!x && typeof x === 'object' && !Array.isArray(x);
    const idOf = x => isObj(x) ? (x.id != null ? 'i:' + x.id : (x.name != null ? 'n:' + x.name : null)) : null;
    if (Array.isArray(cur) && Array.isArray(from) && Array.isArray(to) && [...from, ...to].every(x => idOf(x) != null)) {
        const F = new Map(from.map(x => [idOf(x), x])), T = new Map(to.map(x => [idOf(x), x]));
        let out = cur.filter(x => { const k = idOf(x); return !(k != null && F.has(k) && !T.has(k)); });
        out = out.map(x => { const k = idOf(x); return (k != null && F.has(k) && T.has(k)) ? rebase(x, F.get(k), T.get(k)) : x; });
        for (const [k, x] of T) if (!F.has(k) && !out.some(y => idOf(y) === k)) out.push(copy(x));
        return out;
    }
    if (isObj(cur) && isObj(from) && isObj(to)) {
        if (cur.id != null && from.id != null && cur.id !== from.id) return cur;   // a different thing there now: not the reply's to change
        const out = { ...cur };
        for (const k of new Set([...Object.keys(from), ...Object.keys(to)])) {
            if (!(k in to)) { delete out[k]; continue; }
            if (!(k in from) || !(k in cur)) { if (!(k in from) || !same(from[k], to[k])) out[k] = copy(to[k]); continue; }
            if (!same(from[k], to[k])) out[k] = rebase(cur[k], from[k], to[k]);
        }
        return out;
    }
    return copy(to);
}
function clampEquip(s) {
    for (const sl of SLOTS) {
        const it = s.slots[sl]; if (!it) continue;
        if (typeof it.max === 'number' && it.max < 1) it.max = 1;
        if (typeof it.dur === 'number') it.dur = Math.max(0, Math.min(it.max || 100, Math.round(it.dur)));
    }
    s.msgCount = Math.max(0, Number(s.msgCount) || 0);
    return s;
}
// move the state from the variant now counted to `target` (the state before the reply, or another variant's result)
function moveTo(target) {
    const turn = state.turn;
    const from = turn && turn.applied ? turn.applied : bareState(state);
    state = clampEquip(normalizeState(rebase(bareState(state), from, cloneState(target))));
    if (turn) { turn.applied = cloneState(target); state.turn = turn; }
    if (currentChatId) settings.chatStates[currentChatId] = state;
    turnEpoch++;
    saveState(false); renderPanel(); buildInjection();
}
function dropKept(msg) {
    if (msg.extra) delete msg.extra.rpg_eq_after;
    if (Array.isArray(msg.swipe_info)) msg.swipe_info.forEach(si => { if (si && si.extra) delete si.extra.rpg_eq_after; });
}
function keepVariantResult(id, key) {
    const msg = getContext().chat[id];
    if (!msg || !state || !state.turn || state.turn.id !== id || mesKey(msg) !== key) return;
    const after = { key, state: bareState(state) };
    state.turn.applied = cloneState(after.state);
    if (!msg.extra) msg.extra = {};
    msg.extra.rpg_eq_after = after;
    const si = Array.isArray(msg.swipe_info) ? msg.swipe_info[msg.swipe_id] : null;
    if (si && typeof si === 'object') { if (!si.extra) si.extra = {}; si.extra.rpg_eq_after = cloneState(after); }
    saveState(false);
}
// armour worn by RPG Vitals' reading of the same reply, after this module already kept its result: it is part of the variant
function absorbIntoVariant() {
    if (!state || !state.turn || !state.turn.applied || !turnMsgRef) return;
    const msg = turnMsgRef; const kept = msg.extra && msg.extra.rpg_eq_after;
    if (!kept || kept.key !== mesKey(msg)) return;
    keepVariantResult(state.turn.id, kept.key);
}
function onBotMessage(id) {
    syncChat();   // wear must apply to the chat the message actually belongs to
    const msg = getContext().chat[id];
    if (!msg || msg.is_user || msg.is_system || !state) return;
    const key = mesKey(msg);
    if (turnInFlight && turnInFlight.id === id && turnInFlight.key === key) return;   // a re-entrant fire of the same variant
    const kept = msg.extra && msg.extra.rpg_eq_after;
    turnPending = false;
    if (state.turn && state.turn.id === id) {
        if (kept && kept.key === key) return;                 // this variant was already counted
        moveTo(state.turn.before);                            // a new variant / regeneration / continuation: from before the reply
    } else {
        if (msg.rpg_eq_done === true || (kept && kept.key === key)) return;   // an older reply, already counted
        if (turnMsgRef && turnMsgRef !== msg) dropKept(turnMsgRef);        // the previous reply can no longer be swiped
        state.turn = { id, before: bareState(state), applied: null };
        turnMsgRef = msg;
    }
    msg.rpg_eq_done = true;
    turnInFlight = { id, key };
    const ep = turnEpoch;
    decayTick(id);
    if (state.turn) state.turn.applied = bareState(state);   // the tick is this variant's; the wear reading adds to it when kept
    Promise.resolve(analyzeWear(id)).catch(() => {}).finally(() => {
        if (turnInFlight && turnInFlight.id === id && turnInFlight.key === key) turnInFlight = null;
        if (ep === turnEpoch) keepVariantResult(id, key);
    });
}
// Swiping the last reply. To a variant already counted: its result. To a new one (about to be generated):
// back to before the reply, so the generation sees the gear as the reply found it.
function onSwiped(id) {
    syncChat();
    const msg = getContext().chat[id];
    if (!msg || msg.is_user || msg.is_system || !state || !state.turn || state.turn.id !== id) return;
    turnInFlight = null;
    const kept = msg.extra && msg.extra.rpg_eq_after;
    const generating = !Array.isArray(msg.swipes) || msg.swipe_id >= msg.swipes.length;
    if (!generating && kept && kept.key === mesKey(msg) && kept.state) { moveTo(kept.state); return; }
    moveTo(state.turn.before);
    turnPending = generating;
    if (!generating) onBotMessage(id);   // an older variant with no kept result: count it now
}
function onGenerationDone() {
    if (!turnPending) return;
    turnPending = false;
    if (!state || !state.turn) return;
    const msg = getContext().chat[state.turn.id];
    const kept = msg && msg.extra && msg.extra.rpg_eq_after;
    if (msg && msg === turnMsgRef && kept && kept.state && kept.key === mesKey(msg)) moveTo(kept.state);
}
// The last reply deleted (or removed by "Regenerate"): its wear goes with it.
function onDeleted(len) {
    if (!state || !state.turn || !ownsChat(currentChatId)) return;
    const chat = getContext().chat || [];
    const at = turnMsgRef ? chat.indexOf(turnMsgRef) : -1;
    if (at >= 0) { state.turn.id = at; saveState(false); return; }   // an earlier message went: the reply only moved up
    if (!turnMsgRef && !(typeof len === 'number' && len <= state.turn.id)) return;   // can't tell which went: keep it
    moveTo(state.turn.before);
    delete state.turn; turnInFlight = null; turnMsgRef = null;
    saveState(false);
}

async function analyzeWear(messageId) {
    if (!settings.enabled || !settings.autoWear || !apiKey() || !state) return;
    const myChat = currentChatId;
    const ctx = getContext();
    const msg = ctx.chat[messageId];
    if (!msg || msg.is_user || msg.is_system || !msg.mes) return;
    const worn = SLOTS.filter(s => state.slots[s] && !state.slots[s].broken)
        .map(s => `${s}: "${state.slots[s].name}" (${Math.round(state.slots[s].dur / (state.slots[s].max || 100) * 100)}%)`);
    if (!worn.length) return;
    const who = ctx.name1 || 'the player';
    try {
        const sys = `You track wear-and-tear on "${who}"'s worn clothing/gear in a roleplay. Read ONLY the latest scene and report which of "${who}"'s OWN worn items got physically damaged THIS message — burned, scorched, torn, cut, slashed, soaked, stained, frayed, etc.
Be conservative: most messages damage nothing → return an empty array. React only to clear physical damage to a SPECIFIC garment that "${who}" is wearing. Damage to anyone else's clothes does not count. Match the affected garment to the correct slot.
"${who}"'s worn items by slot:
${worn.join('\n')}
For each damaged item give its slot key and how much durability it loses (severity: a scuff/singe ~3-8, a burn/tear/cut ~12-30, severe ~40-60). Slot key must be exactly one of: head, top, bottom, boots, accessory, weapon.
Respond strictly JSON: {"wear":[{"slot":"bottom","amount":15,"reason":"<short, in ${genLang()}>"}]}`;
        const myEpoch = turnEpoch;
        const res = await callAI(sys, String(msg.mes).slice(0, 1600));
        if (!ownsChat(myChat) || myEpoch !== turnEpoch) return;   // chat changed, or the reply was swiped, during the request
        if (!res || !Array.isArray(res.wear) || !res.wear.length) return;
        const notes = [];
        let broke = null;
        for (const w of res.wear) {
            if (!w || !SLOTS.includes(w.slot)) continue;
            const it = state.slots[w.slot];
            if (!it || it.broken) continue;
            const amt = Math.min(60, Math.max(1, parseInt(w.amount) || 0));
            it.dur = Math.max(0, it.dur - amt);
            notes.push(`${escapeHtml(it.name)} −${amt}%`);
            if (it.dur <= 0) { it.broken = true; broke = it.name; maybeGradeDrop(it); }
        }
        if (notes.length) {
            saveState(false); renderPanel(); buildInjection();
            toastr.info(t('wear_changed') + ' ' + notes.join(', '));
            if (broke) toastr.warning(t('toast_broke', { name: escapeHtml(broke) }));
        }
    } catch (e) { /* silent: never disrupt chat */ }
}

function patchItem(slot) {
    const it = state.slots[slot];
    if (!it) return;
    // A field patch is an emergency improvisation, not an endless free repair. Each item allows only
    // a few SUCCESSFUL patches (settings.patchLimit); after that it must be properly repaired.
    const limit = Math.max(1, parseInt(settings.patchLimit) || 3);
    if (typeof it.patchesLeft !== 'number') it.patchesLeft = limit; // lazy init (covers old saves too)
    if (it.patchesLeft <= 0) { toastr.warning(t('toast_patch_none')); return; } // exhausted → do nothing
    if (!it.broken && it.dur >= (it.max || 100)) { toastr.info(t('patch_full')); return; } // whole: a patch would only fray it
    // every patch attempt frays the garment a little: its ceiling drops
    const wear = Math.max(0, settings.patchWear || 0);
    if (wear > 0) it.max = Math.max(10, (it.max || 100) - wear);
    const chance = Number.isFinite(Number(settings.patchChance)) ? Number(settings.patchChance) : 35;
    if (chance > 0 && Math.random() * 100 <= chance) {
        const gain = Math.floor((it.max || 100) * 0.2);
        it.dur = Math.min(it.max || 100, it.dur + gain);
        it.broken = false;
        it.patchesLeft = Math.max(0, it.patchesLeft - 1); // only a patch that HOLDS uses up a charge
        toastr.success(t('toast_patch_ok', { n: gain }) + ' ' + t('patch_left', { n: it.patchesLeft }));
    } else {
        /* A failed patch used to leave durability untouched while the ceiling had just
           been lowered — and the bar shows durability AGAINST the ceiling, so the
           percentage went UP. The item looked repaired by failing to repair it.

           Durability now drops by the same amount the ceiling did, so a failed attempt
           gains nothing and frays the garment a little, which is what the wear was
           always meant to represent. */
        if (wear > 0) it.dur = Math.max(0, it.dur - wear);
        it.dur = Math.min(it.max || 100, it.dur);
        toastr.error(t('toast_patch_fail'));
    }
    saveState(); renderPanel(); buildInjection();
}
function repairItem(slot) {
    const it = state.slots[slot];
    if (!it) return;
    it.dur = it.max || 100; it.broken = false;
    it.patchesLeft = Math.max(1, parseInt(settings.patchLimit) || 3); // a proper repair renews field patches
    saveState(); renderPanel(); buildInjection();
    toastr.success(t('toast_repaired', { name: escapeHtml(it.name) }));
}
function removeSlot(slot) {
    dropWornBuff(slot);   // never leave an orphaned "while worn" buff in Vitals
    state.slots[slot] = null;
    saveState(); renderPanel(); buildInjection();
    toastr.info(t('toast_removed'));
}
function equipSlot(slot, name, desc, max, dur) {
    const m = Math.max(1, parseInt(max) || 100);
    let d = parseInt(dur);
    if (!isFinite(d)) d = m;              // blank → full
    d = Math.max(0, Math.min(m, d));      // clamp to 0..max
    dropWornBuff(slot);   // a manually added piece has no buff — clear any leftover from the old one
    state.slots[slot] = { id: genId(), name: name, desc: desc || '', dur: d, max: m, broken: d <= 0, grade: rollGrade(), armor: SLOT_BASE_ARMOR[slot] || 0, attack: SLOT_BASE_ATTACK[slot] || 0 };
    pendingSlot = null;
    saveState(); renderPanel(); buildInjection();
    toastr.success(t('toast_equipped', { name: escapeHtml(name) }));
}

// Recognises "empty"/"none" answers the model sometimes returns for a slot,
// so the slot is left empty rather than equipping a placeholder item.
const NONE_WORDS = new Set(['', 'none', 'no', 'n/a', 'na', '-', '—', '–', 'empty', 'null', 'nothing',
    'нет', 'нету', 'ничего', 'пусто', 'отсутствует', 'не указано', 'нет данных']);
function isNoneName(name) {
    const n = String(name || '').trim().toLowerCase().replace(/[.!,;:"'()\[\]]/g, '').trim();
    if (!n) return true;
    if (NONE_WORDS.has(n)) return true;
    if (/^отсутств/.test(n)) return true;
    if (/^(нет|нету|ничего|none|no|не указан|нет данных)(\s|$)/.test(n)) return true;
    return false;
}

async function autoOutfit() {
    if (!settings.enabled) return;
    const myChat = currentChatId;
    const ctx = getContext();
    let persona = '';
    try {
        if (typeof ctx.substituteParams === 'function') persona = ctx.substituteParams('{{persona}}') || '';
        if (!persona || !persona.trim()) { try { persona = (window.power_user && window.power_user.persona_description) || ''; } catch (e) {} }
        if (!persona || !persona.trim()) { try { const d = ctx.substituteParams('{{description}}') || ''; if (d && !/\{\{/.test(d)) persona = d; } catch (e) {} }
    } catch (e) { persona = ''; }
    const who = ctx.name1 || 'the player';
    // The persona is often not where the outfit lives: it is described in the first message,
    // in the scenario, or changes mid-story ("she slips into the red dress"). Read those too —
    // and if the persona is empty, the story alone is still enough to dress from.
    const chat = ctx.chat || [];
    const firstMsg = chat.length ? String(chat[0].mes || '').substring(0, 900) : '';
    const recent = chat.slice(-8).filter(m => !m.is_system).map(m => `${m.name}: ${String(m.mes || '').substring(0, 400)}`).join('\n').slice(-1600);
    if ((!persona || !persona.trim()) && !firstMsg && !recent) { toastr.warning(t('toast_outfit_nodesc')); return; }
    toastr.info(t('toast_outfit_gen'));
    try {
        const sys = `You are dressing the PLAYER character (the user, named "${who}") in an RPG — this is the USER's own gear, NOT the AI character's.
From the material below, identify what "${who}" THEMSELVES currently wears and carries as clothing/gear across these slots: head, top, bottom, boots, accessory.
Priority when sources disagree: the RECENT SCENE is the most current (the player may have changed clothes), then the STORY OPENING, then the player description. Ignore what other characters wear.
Fill a slot ONLY if the material clearly mentions or strongly implies an item for it on "${who}". If the player has nothing for a slot (for example no headwear), leave that slot's name EMPTY ("") — do NOT invent a default, and never write placeholder words like "none" or "нет". Keep names short (1-4 words) and descriptions one short sentence.
Write ALL names and descriptions strictly in ${genLang()}.
Output strictly JSON: {"head":{"name":"","desc":""},"top":{"name":"","desc":""},"bottom":{"name":"","desc":""},"boots":{"name":"","desc":""},"accessory":{"name":"","desc":""}}`;
        const usr = [
            (persona && persona.trim()) ? `${who}'s own description:\n${String(persona).substring(0, 1200)}` : '',
            firstMsg ? `STORY OPENING:\n${firstMsg}` : '',
            recent ? `RECENT SCENE (most current):\n${recent}` : ''
        ].filter(Boolean).join('\n\n');
        const res = await callAI(sys, usr);
        if (!ownsChat(myChat)) return;   // chat changed during the request
        const moved = [];
        for (const s of SLOTS) {
            const piece = res[s];
            if (piece && aiName(piece.name) && !isNoneName(piece.name)) {
                piece.name = aiName(piece.name);
                const was = state.slots[s];
                // the same piece already on: keep it as it is (its wear, repairs and grade)
                if (was && String(was.name).trim().toLowerCase() === piece.name.trim().toLowerCase()) continue;
                // a different piece takes the slot: the old one goes to the backpack instead of vanishing
                if (was && !isNoneName(was.name) && invApi()) { invApi().add({ name: was.name, desc: was.desc, type: was.type, dur: was.dur, max: was.max, broken: was.broken, grade: clampGrade(was.grade), armor: was.armor, attack: was.attack, buff: was.buff, patchesLeft: was.patchesLeft }); moved.push(was.name); }
                dropWornBuff(s);   // the replaced piece may carry a "while worn" buff — clear it,
                                   // or it would stay applied in Vitals forever (orphaned eq: tag)
                const st = startState(false);
                state.slots[s] = { id: genId(), name: String(piece.name), desc: String(piece.desc || ''), dur: st.dur, max: 100, broken: st.broken, grade: rollGrade(), armor: SLOT_BASE_ARMOR[s] || 0, attack: SLOT_BASE_ATTACK[s] || 0 };
            } else if (piece && isNoneName(piece.name) && state.slots[s] && isNoneName(state.slots[s].name)) {
                // clean up a placeholder item added by an earlier auto-outfit run
                dropWornBuff(s);
                state.slots[s] = null;
            }
        }
        saveState(); renderPanel(); buildInjection();
        toastr.success(t('toast_outfit_done') + (moved.length ? ' ' + t('toast_outfit_moved', { list: moved.map(escapeHtml).join(', ') }) : ''));
    } catch (e) {
        toastr.error(t('toast_outfit_err'));
    }
}

function invApi() { return (window.RPG && window.RPG.inventory && window.RPG.inventory.available) ? window.RPG.inventory : null; }
function vitApi() { return (window.RPG && window.RPG.vitals && window.RPG.vitals.available) ? window.RPG.vitals : null; }
// apply / drop the "while worn" effect a crafted piece carries
function applyWornBuff(slot, buff) {
    const vit = vitApi(); if (!vit || !buff || !buff.name) return;
    vit.addBuff({ name: String(buff.name), effect: String(buff.effect || ''), kind: buff.kind === 'debuff' ? 'debuff' : 'buff', duration: null, tag: 'eq:' + slot });
}
function dropWornBuff(slot) { const vit = vitApi(); if (vit) vit.removeBuff('eq:' + slot); }
const SLOT_MEANING = {
    head: 'headwear worn on the head: hats, hoods, helmets, crowns',
    top: 'upper-body clothing/armor: shirts, tunics, coats, chestplates',
    bottom: 'lower-body clothing/armor: trousers, skirts, leg armor',
    boots: 'footwear: boots, shoes, sandals, greaves',
    accessory: 'a small worn item: jewelry, amulets, belts, gloves, glasses',
    weapon: 'a hand-held weapon or tool wielded in the hands: swords, daggers, axes, bows, staves, guns, wands'
};
async function checkSlotFit(slot, item) {
    const sys = `You check whether an item can realistically be WORN by a person in a given equipment slot.
Slot: "${t('slot_' + slot)}" — ${SLOT_MEANING[slot] || ''}.
Item: "${item.name}" (${item.desc || 'no description'}).
If a person could not sensibly wear THIS item in THIS slot (e.g. an inkwell on the legs, a sword as a hat), it is NOT ok.
Respond strictly JSON: {"ok": true/false, "reason": "<one short sentence in ${genLang()}>"}`;
    const res = await callAI(sys, 'Judge whether it fits.');
    return { ok: !!res.ok, reason: res.reason || '' };
}
async function equipFromInventory(slot, invId) {
    const inv = invApi(); if (!inv) return;
    const myChat = currentChatId;
    const it = inv.list().find(i => i.id === invId);
    if (!it) return;
    // hard type gate first — an accessory can't go on the torso, food can't be worn, etc.
    if (!slotTypeOk(slot, it.type)) { toastr.warning(t('toast_wrong_slot', { name: escapeHtml(it.name), slot: t('slot_' + slot), reason: t('wrong_type_reason') })); return; }
    if (settings.aiCheckEquip && apiKey()) {
        toastr.info(t('toast_checking'));
        try {
            const fit = await checkSlotFit(slot, it);
            if (!ownsChat(myChat)) return;   // chat changed during the request
            if (!fit.ok) { toastr.warning(t('toast_wrong_slot', { name: escapeHtml(it.name), slot: t('slot_' + slot), reason: escapeHtml(fit.reason) })); return; }
        } catch (e) { /* if the check fails, don't block the player */ }
        // the item could have been eaten/sold/consumed while the AI was thinking —
        // equipping the stale copy then would duplicate it out of thin air
        if (!inv.list().some(i => i.id === invId)) return;
    }
    const max = (typeof it.max === 'number') ? it.max : 100;
    const dur = (typeof it.dur === 'number') ? it.dur : max;
    state.slots[slot] = { id: genId(), name: it.name, desc: it.desc || '', type: it.type, dur: dur, max: max, broken: !!it.broken || dur <= 0, grade: clampGrade(it.grade || rollGrade()), armor: (typeof it.armor === 'number') ? it.armor : (SLOT_BASE_ARMOR[slot] || 0), attack: (typeof it.attack === 'number') ? it.attack : (SLOT_BASE_ATTACK[slot] || 0), buff: (it.buff && it.buff.name) ? it.buff : undefined, patchesLeft: (typeof it.patchesLeft === 'number') ? it.patchesLeft : undefined };
    dropWornBuff(slot); // clear any leftover from a previous piece in this slot
    if (state.slots[slot].buff) applyWornBuff(slot, state.slots[slot].buff);
    inv.remove(invId);
    pendingSlot = null; detailSlot = slot;
    saveState(); renderPanel(); buildInjection();
    toastr.success(t('toast_equipped', { name: escapeHtml(it.name) }));
}
async function repairWithItem(slot, invId) {
    const myChat = currentChatId;
    const inv = invApi(); if (!inv) { toastr.warning(t('no_inv_repair')); return; }
    const gear = state.slots[slot];
    const mat = inv.list().find(i => i.id === invId);
    if (!gear || !mat) return;
    toastr.info(t('rep_checking'));
    try {
        const sys = `You are the logic arbiter for repairing worn gear with a material.
Item to repair: "${gear.name}" (${gear.desc || 'no description'}) — currently ${gear.broken ? 'BROKEN' : 'damaged'}.
Offered material/tool: "${mat.name}" (${mat.desc || 'no description'}).
Decide REALISTICALLY whether this material/tool could plausibly mend THIS item (e.g. needle & thread mend cloth; a whetstone/metal mend a blade; an inkwell cannot fix boots).
If logical, choose how much durability a FULL fresh use would restore.
Respond strictly JSON: {"logical": true/false, "amount": <integer 0-100>, "reason": "<one short sentence in ${genLang()}>"}`;
        const res = await callAI(sys, 'Judge the repair attempt.');
        if (!ownsChat(myChat)) return;   // chat changed during the request
        if (!res.logical) { toastr.warning(t('rep_rejected', { item: escapeHtml(mat.name), reason: escapeHtml(res.reason || '') })); return; }
        // the material could have been eaten/sold while the AI was thinking
        if (!inv.list().some(i => i.id === invId)) return;

        const cond = (typeof mat.cond === 'number') ? mat.cond : 100;           // material's own condition 0-100
        const baseChance = (typeof mat.chance === 'number') ? mat.chance : 60;  // its success rating
        const effChance = Math.max(5, Math.round(baseChance * (cond / 100)));   // worn tool is less reliable
        const aiAmt = Math.max(1, Math.min(100, parseInt(res.amount) || 25));
        const good = (Math.random() * 100) <= effChance;
        // never a full repair: partial, scaled by the material's remaining condition
        const factor = (good ? 0.6 : 0.25) * (cond / 100);
        // a smith's or a tailor's craft learned at the Vendors mends a little better
        const craftB = (window.RPG && window.RPG.crafts && typeof window.RPG.crafts.bonus === 'function') ? (Number(window.RPG.crafts.bonus('repair')) || 0) : 0;
        const restore = Math.max(1, Math.min(100, Math.round(aiAmt * factor * (1 + Math.max(0, Math.min(30, craftB)) / 100))));

        if (window.RPG && window.RPG.equipment) window.RPG.equipment.repair(slot, restore);
        else { gear.dur = Math.min(gear.max || 100, gear.dur + Math.round((gear.max || 100) * restore / 100)); if (gear.dur > 0) gear.broken = false; }

        // wear the material; delete it at 0
        const wearPerUse = 34; // ~3 uses from a fresh material
        const r = inv.consumeAsMaterial(invId, wearPerUse);
        const tail = r.consumed ? t('rep_used_up', { item: escapeHtml(mat.name) }) : t('rep_left', { item: escapeHtml(mat.name), n: r.left });
        toastr.success(t(good ? 'rep_ok' : 'rep_poor', { gear: escapeHtml(gear.name), item: escapeHtml(mat.name), n: restore, reason: escapeHtml(res.reason || '') }) + ' ' + tail);
        saveState(); renderPanel(); buildInjection();
    } catch (e) { toastr.error(t('rep_err')); }
}
function unequipToInventory(slot) {
    const it = state.slots[slot]; if (!it) return;
    const inv = invApi();
    if (!inv) { toastr.warning(t('unequip_noinv')); return; }   // the button says "to the backpack": never destroy it instead
    dropWornBuff(slot);
    if (inv) { inv.add({ name: it.name, desc: it.desc, type: it.type, dur: it.dur, max: it.max, broken: it.broken, grade: clampGrade(it.grade), armor: it.armor, attack: it.attack, buff: it.buff, patchesLeft: it.patchesLeft }); toastr.success(t('toast_unequipped', { name: escapeHtml(it.name) })); }
    else { toastr.info(t('toast_discarded')); }
    state.slots[slot] = null; detailSlot = null;
    saveState(); renderPanel(); buildInjection();
}
function discardSlot(slot) {
    dropWornBuff(slot);
    state.slots[slot] = null; detailSlot = null;
    saveState(); renderPanel(); buildInjection();
    toastr.info(t('toast_discarded'));
}
// where the note goes: the top of the prompt (as always), or the chat at its depth
function injPos() { return settings.inChat ? 1 : 2; }
function buildInjection() {
    if (!settings.enabled || !state || settings.injectDepth < 0) {
        setExtensionPrompt(PROMPT_KEY, '', injPos(), 0, false, extension_prompt_roles.SYSTEM);
        return;
    }
    const parts = [];
    for (const s of SLOTS) {
        const it = state.slots[s];
        if (it) parts.push(`${t('slot_' + s)}: ${it.name} (${stateWord(it)})`);
    }
    let text = '';
    if (parts.length) {
        const extra = [];
        if (settings.injectStats !== false) {
            if (settings.affectHp) { const def = totalDefense(); if (def > 0) extra.push(t('inject_defense', { def })); }
            const w = weaponInfo();
            if (w && w.atk > 0) extra.push(t('inject_weapon', { name: w.name, atk: w.atk }) + (w.grade ? ` [${t('grade_' + w.grade)}]` : ''));
        }
        const tail = extra.length ? ` (${extra.join('; ')})` : '';
        const outfit = (state.sets && state.sets.length > 1) ? ` (${setName(activeSetObj())})` : '';
        text = `\n[${t('inject_wearing')}${outfit} — ${parts.join('; ')}.${tail} ${t('inject_see')}.]\n`;
    }
    setExtensionPrompt(PROMPT_KEY, text, injPos(), settings.injectDepth, false, extension_prompt_roles.SYSTEM);
}

// ---- UI ----
function renderButton() {
    if ($('#rpg-eq-btn').length === 0) {
        $('body').append(`<div class="rpg-floating-btn" id="rpg-eq-btn" title="${escapeHtml(t('btn_title'))}"><i class="fa-solid fa-shirt"></i></div>`);
    }
    if ($('#rpg-eq-modal').length === 0) {
        $('body').append(`
            <div class="rpg-modal rpg-eq-modal" id="rpg-eq-modal">
                <div class="rpg-modal-header" id="rpg-eq-drag"><span><i class="fa-solid fa-shirt"></i> <span id="rpg-eq-title">${escapeHtml(t('panel_title'))}</span></span> <i class="fa-solid fa-xmark rpg-modal-close"></i></div>
                <div class="rpg-eq-body" id="rpg-eq-body"></div>
            </div>`);
        makeModalDraggable(document.getElementById('rpg-eq-modal'), document.getElementById('rpg-eq-drag'));
        // Delegated + namespaced: a direct binding used to be stripped by sibling
        // extensions doing a blanket $('.rpg-modal-close').off('click').
        $(document).off('click.rpgEqClose').on('click.rpgEqClose', '#rpg-eq-modal .rpg-modal-close', () => (eqdOpened = false, $('#rpg-eq-modal').removeClass('visible')));
        window.addEventListener('resize', () => { if ($('#rpg-eq-modal').hasClass('visible')) fitDossier(); });
        document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && $('#rpg-eq-modal').hasClass('visible') && !document.getElementById('rpg-angel')) { eqdOpened = false; $('#rpg-eq-modal').removeClass('visible'); } });
    }
    if (!settings.enabled) { $('#rpg-eq-btn').hide(); return; }
    $('#rpg-eq-btn').show();
    $('#rpg-eq-btn').off('click').on('click', () => {
        renderPanel();
        const m = document.getElementById('rpg-eq-modal');
        // Cleared here, where the opening animation is supposed to start, so a window
        // that was dragged last time still pops the next time it is opened.
        if (m && !m.classList.contains('visible')) m.style.animation = '';
        $('#rpg-eq-modal').toggleClass('visible');
    });
}

function makeModalDraggable(elmnt, handle) {
    if (!handle) return;
    handle.onmousedown = (e) => {
        if (e.target.closest('.rpg-modal-close')) return;
        e.preventDefault();

        /* The canonical approach: remember how far the pointer is from the window's
           corner, then keep that distance for the whole drag. Nothing is written to
           transform at all.

           The previous version moved the window with transform, which is the same
           property the opening animation and the fit-to-width scaling use — they
           overwrote each other, and the window drifted the wrong way. Writing left and
           top directly cannot collide with any of them.

           Layout is still never read during the drag: the one measurement happens on
           mousedown, and the writes are batched into one animation frame. */
        const rect = elmnt.getBoundingClientRect();
        const shiftX = e.clientX - rect.left;
        const shiftY = e.clientY - rect.top;

        let x = rect.left, y = rect.top, queued = false;

        const paint = () => {
            queued = false;
            elmnt.style.left = x + 'px';
            elmnt.style.top = y + 'px';
        };

        // Position it once up front so the very first frame is already correct even if
        // the window was placed by a CSS rule rather than by an earlier drag.
        elmnt.style.left = rect.left + 'px';
        elmnt.style.top = rect.top + 'px';

        const onMove = (ev) => {
            ev.preventDefault();
            x = ev.clientX - shiftX;
            y = ev.clientY - shiftY;
            if (!queued) { queued = true; requestAnimationFrame(paint); }
        };

        const onUp = () => {
            document.removeEventListener('mousemove', onMove);
            document.removeEventListener('mouseup', onUp);
            paint();                       // commit the last position, unqueued
        };

        document.addEventListener('mousemove', onMove, { passive: false });
        document.addEventListener('mouseup', onUp);
    };
}

// ---- evidence-board dossier (design ported from equipment-dossier) ----
const EQ_ICONS = {
    head: '<path d="M3 16c2-1 4-1.5 9-1.5S19 15 21 16M6 13c0-3.5 2.5-6 6-6s6 2.5 6 6"/>',
    top: '<path d="M9 4 6 7l-3 1 1 3 2-1v10h12V10l2 1 1-3-3-1-3-3c-1.5 1.5-4 1.5-6 0Z"/>',
    bottom: '<path d="M8 4h8l3 16H5L8 4Z"/><path d="M12 4v16"/>',
    boots: '<path d="M3 9c2 0 3 1 4 3 1.5 0 5 .5 8 2 2 1 6 1 6 1v2H3V9Z"/>',
    accessory: '<path d="M6 4h12l3 5-9 11L3 9l3-5Z"/><path d="M3 9h18M9 4l3 16M15 4l-3 16"/>',
    weapon: '<path d="M14 3l7 7-2 2-3-1-7 7-2 4-1-1 4-2 7-7-1-3 2-2Z"/>'
};
const EQ_LAYOUT = {
    weapon:    { x: -6, y: 14,  rot: -12, pin: [40, 22] },
    head:      { x: 182, y: -10, rot: 5,  pin: [234, -4] },
    top:       { x: 24, y: 118, rot: -8,  pin: [76, 124] },
    bottom:    { x: 152, y: 196, rot: 7,  pin: [204, 202] },
    boots:     { x: 300, y: 150, rot: -6, pin: [352, 156] },
    accessory: { x: 392, y: 64, rot: 10,  pin: [444, 70] }
};
const EQ_ORDER = ['weapon', 'head', 'top', 'bottom', 'boots', 'accessory'];
const EQ_CENTER = [230, 160];
const EQ_ARMOR_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M12 2 4 6v6c0 4.5 3.2 8 8 10 4.8-2 8-5.5 8-10V6l-8-4Z"/></svg>';
function condGrad(p) {
    return p >= 70 ? 'linear-gradient(90deg,#3f5a1c,#5d7e30)'
        : p >= 40 ? 'linear-gradient(90deg,#8a6a16,#bd9020)'
        : 'linear-gradient(90deg,#591a15,#9a382d)';
}

function buildReport() {
    if (!detailSlot) {
        return `<div class="eqd-rpt-in">
            <span class="eqd-kind">${escapeHtml(t('dossier_hint_k'))}</span>
            <h2 class="eqd-name eqd-name-muted">${escapeHtml(t('dossier_hint_n'))}</h2>
            <p class="eqd-desc">${escapeHtml(t('detail_hint'))}</p></div>`;
    }
    const sl = detailSlot, it = state.slots[sl];
    if (pendingSlot === sl || !it) {
        const inv = invApi();
        const items = inv ? inv.list() : [];
        const fromInv = (inv && items.length) ? `
            <div class="eqd-row two">
                <select class="eqd-sel rpg-eq-from-inv"><option value="">${escapeHtml(t('pick_item'))}</option>${items.map(i => `<option value="${escapeHtml(i.id)}">${escapeHtml(i.name)}${(typeof i.dur === 'number') ? ` (${Math.round(i.dur / (i.max || 100) * 100)}%)` : ''}</option>`).join('')}</select>
                <button class="eqd-btn eqd-btn-fix rpg-eq-equip-inv" data-slot="${sl}">${escapeHtml(t('equip'))}</button>
            </div>` : '';
        const manual = editMode ? `
            <input type="text" class="eqd-input rpg-eq-in-name" placeholder="${escapeHtml(t('name_ph'))}">
            <input type="text" class="eqd-input rpg-eq-in-desc" placeholder="${escapeHtml(t('desc_ph'))}">
            <div class="eqd-row two">
                <input type="number" class="eqd-input eqd-input-num rpg-eq-in-dur" min="0" placeholder="${escapeHtml(t('dur_ph'))}" title="${escapeHtml(t('dur_ph'))}">
                <input type="number" class="eqd-input eqd-input-num rpg-eq-in-max" min="1" value="100" placeholder="${escapeHtml(t('max_ph'))}" title="${escapeHtml(t('max_ph'))}">
                <button class="eqd-btn eqd-btn-patch rpg-eq-save" data-slot="${sl}">${escapeHtml(t('save'))}</button>
            </div>` : (!fromInv ? `<p class="eqd-desc">${escapeHtml(t('empty_hint'))}</p>` : '');
        return `<div class="eqd-rpt-in">
            <span class="eqd-kind">${escapeHtml(t('slot_' + sl))}</span>
            <h2 class="eqd-name eqd-name-muted">${escapeHtml(t('slot_empty_title'))}</h2>
            <p class="eqd-desc">${escapeHtml(t('slot_empty_desc'))}</p>
            <div class="eqd-repair">
                <div class="eqd-repair-h">${escapeHtml(t('from_backpack'))}</div>
                ${fromInv}${manual}
                <div class="eqd-row" style="margin-top:9px;"><button class="eqd-btn eqd-btn-ghost rpg-eq-cancel">${escapeHtml(t('cancel'))}</button></div>
            </div></div>`;
    }
    const pct = Math.max(0, Math.min(100, Math.round((it.dur / (it.max || 100)) * 100)));
    const damaged = it.broken || it.dur < (it.max || 100);
    const weap = (sl === 'weapon') ? weaponInfo() : null;
    const statVal = (sl === 'weapon') ? (weap ? weap.atk : 0) : pieceArmor(it);
    const statLbl = (sl === 'weapon') ? t('stat_attack') : t('stat_armor');
    let repairInner;
    if (editMode) {
        repairInner = `<div class="eqd-repair-h">${escapeHtml(t('gm_actions'))}</div>
            <div class="eqd-row">
                <button class="eqd-btn eqd-btn-fix rpg-eq-unequip" data-slot="${sl}"${invApi() ? '' : ` disabled title="${escapeHtml(t('unequip_noinv'))}"`}>${escapeHtml(t('unequip'))}</button>
                <button class="eqd-btn eqd-btn-patch rpg-eq-repair" data-slot="${sl}">${escapeHtml(t('repair'))}</button>
            </div>
            <div class="eqd-row two"><button class="eqd-btn eqd-btn-danger rpg-eq-discard" data-slot="${sl}">${escapeHtml(t('discard'))}</button></div>`;
    } else {
        const invR = invApi();
        let mat = '';
        if (damaged) {
            if (!invR) mat = `<p class="eqd-desc">${escapeHtml(t('no_inv_repair'))}</p>`;
            else {
                const mats = invR.list();
                mat = mats.length ? `<div class="eqd-row two">
                    <select class="eqd-sel rpg-eq-mat"><option value="">${escapeHtml(t('pick_material'))}</option>${mats.map(i => `<option value="${escapeHtml(i.id)}">${escapeHtml(i.name)}${(typeof i.cond === 'number') ? ` (${i.cond}%)` : ''}</option>`).join('')}</select>
                    <button class="eqd-btn eqd-btn-fix rpg-eq-dorepair" data-slot="${sl}">${escapeHtml(t('do_repair'))}</button></div>` : `<p class="eqd-desc">${escapeHtml(t('no_materials'))}</p>`;
            }
        }
        const pLimit = Math.max(1, parseInt(settings.patchLimit) || 3);
        const pLeft = (typeof it.patchesLeft === 'number') ? it.patchesLeft : pLimit;
        const patchBtn = !damaged
            ? `<button class="eqd-btn eqd-btn-patch rpg-eq-patch" data-slot="${sl}" disabled title="${escapeHtml(t('patch_full'))}">${escapeHtml(t('patch'))} (${pLeft})</button>`
            : pLeft > 0
            ? `<button class="eqd-btn eqd-btn-patch rpg-eq-patch" data-slot="${sl}">${escapeHtml(t('patch'))} (${pLeft})</button>`
            : `<button class="eqd-btn eqd-btn-patch rpg-eq-patch" data-slot="${sl}" disabled title="${escapeHtml(t('toast_patch_none'))}">${escapeHtml(t('patch'))} ✕</button>`;
        const unequipBtn = `<button class="eqd-btn eqd-btn-ghost rpg-eq-unequip" data-slot="${sl}"${invR ? '' : ` disabled title="${escapeHtml(t('unequip_noinv'))}"`}>${escapeHtml(t('unequip'))}</button>`;
        repairInner = `<div class="eqd-repair-h">${escapeHtml(t('repair_with'))}</div>
            <div class="eqd-row">${patchBtn}${unequipBtn}</div>
            ${mat}`;
    }
    return `<div class="eqd-rpt-in">
        <span class="eqd-kind">${escapeHtml(t('slot_' + sl))}</span>
        <h2 class="eqd-name">${escapeHtml(it.name)}</h2>
        ${(it.attack || it.armor) ? `<div class="eqd-gradeline g${clampGrade(it.grade)}" style="--gcol:${GRADE_COLOR[clampGrade(it.grade)]}"><span class="eqd-gstars">${'★'.repeat(clampGrade(it.grade))}${'☆'.repeat(GRADE_MAX - clampGrade(it.grade))}</span> ${escapeHtml(t('grade_' + clampGrade(it.grade)))} <small>×${gradeMult(it.grade)}</small></div>` : ''}
        ${it.desc ? `<p class="eqd-desc">${escapeHtml(it.desc)}</p>` : ''}
        <div class="eqd-meta">
            <div class="eqd-armor">${EQ_ARMOR_SVG}<div><div class="eqd-l">${escapeHtml(statLbl)}</div><div class="eqd-v">${statVal}</div></div></div>
            <div class="eqd-big"><div class="eqd-track"><i style="width:${pct}%;background:${condGrad(pct)}"></i><span>${it.broken ? escapeHtml(stateWord(it)) : pct + '% — ' + escapeHtml(stateWord(it))}</span></div></div>
        </div>
        <div class="eqd-repair">${repairInner}</div></div>`;
}

const SET_ICON = {
    day: '<circle cx="12" cy="12" r="4"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M4.9 19.1 7 17M17 7l2.1-2.1"/>',
    fight: '<path d="M12 3 5 6v6c0 4 3 7 7 9 4-2 7-5 7-9V6l-7-3Z"/><path d="M9 12l2 2 4-4"/>',
    sleep: '<path d="M20 14.5A8 8 0 0 1 9.5 4 8 8 0 1 0 20 14.5Z"/>',
    custom: '<path d="M12 6a2 2 0 1 1 2 2c-1 .4-2 1-2 2M12 10 3 17h18l-9-7Z"/>'
};
function setTabsHtml() {
    if (!state || !state.sets) return '';
    return state.sets.map(x => {
        const on = x.id === state.activeSet;
        const n = setItems(on ? state.slots : state.wardrobe[x.id]).length;
        return `<button class="eqd-set c-${x.color}${on ? ' on' : ''}" data-set="${escapeHtml(x.id)}" role="tab" aria-selected="${on}" title="${escapeHtml(setName(x))}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${SET_ICON[x.kind] || SET_ICON.custom}</svg><span class="eqd-set-n">${escapeHtml(setName(x))}</span><span class="eqd-set-c">${n}</span></button>`;
    }).join('') + (state.sets.length < SET_MAX ? `<button class="eqd-set eqd-set-add" title="${escapeHtml(t('set_add'))}" aria-label="${escapeHtml(t('set_add'))}">+</button>` : '');
}
function setEditHtml() {
    const x = activeSetObj(); if (!x) return '';
    return `<div class="eqd-setedit"><span class="eqd-setedit-l">${escapeHtml(t('set_lbl'))}</span>
        <input type="text" class="eqd-input eqd-setname" maxlength="24" value="${escapeHtml(setName(x))}" aria-label="${escapeHtml(t('set_rename'))}" placeholder="${escapeHtml(t('set_rename'))}">
        ${state.sets.length > 1 ? `<button class="eqd-btn eqd-btn-danger eqd-setdel">${escapeHtml(t('set_del'))}</button>` : ''}</div>`;
}
function fitDossier() {
    const d = document.getElementById('rpg-eq-dossier');
    if (!d) return;
    /* This is the jitter. Resetting the scale to 1 makes the browser lay the whole
       dossier out at full size, offsetHeight is read from that state, and only then
       is the real scale put back — so between the two paints the card genuinely jumps
       to full size and shrinks again, on every single redraw.

       Measured before anything is written instead: getBoundingClientRect reports the
       SCALED height, so the previous scale is divided back out to recover the natural
       one. One write, nothing to see. */
    const prev = d.dataset.scale ? parseFloat(d.dataset.scale) : 1;
    const naturalH = (d.getBoundingClientRect().height / (prev || 1)) || 720;
    const availW = Math.min(460, window.innerWidth * 0.96) - 4;
    const availH = window.innerHeight - 60;
    const s = Math.min(1, availW / 540, availH / naturalH);   // 500 of folder + the outfit tabs on its edge
    d.style.transform = 'scale(' + s + ')';
    d.dataset.scale = String(s);
    if (d.parentElement) d.parentElement.style.height = (naturalH * s) + 'px';
}

let eqdOpened = false;   // has the dossier been drawn once already in this session
function renderPanel() {
    const body = $('#rpg-eq-body');
    if (body.length === 0 || !state) return;
    const who = (getContext().name1) || t('subject_default');

    let photos = '', lines = '';
    for (const sl of EQ_ORDER) {
        const L = EQ_LAYOUT[sl];
        const it = state.slots[sl];
        const empty = !it;
        const pct = empty ? 0 : Math.max(0, Math.min(100, Math.round((it.dur / (it.max || 100)) * 100)));
        const cls = (empty ? ' empty' : '') + (it && it.broken ? ' broken' : '') + (detailSlot === sl ? ' active' : '') + ((!empty && (it.attack || it.armor)) ? (' graded g' + clampGrade(it.grade)) : '');
        const gStyle = (!empty && (it.attack || it.armor)) ? ` style=\"left:${L.x}px;top:${L.y}px;--gcol:${GRADE_COLOR[clampGrade(it.grade)]}\"` : ` style=\"left:${L.x}px;top:${L.y}px;\"`;
        lines += `<line x1="${EQ_CENTER[0]}" y1="${EQ_CENTER[1]}" x2="${L.pin[0]}" y2="${L.pin[1]}" class="${empty ? 'eqd-dash' : ''}${(detailSlot === sl && !empty) ? ' eqd-on' : ''}"></line>`;
        photos += `<div class="eqd-photo${cls}" data-slot="${sl}"${gStyle} tabindex="0">
            <div class="eqd-inner" style="--rot:${L.rot}deg">
                <span class="eqd-pin"></span>
                ${(!empty && (it.attack || it.armor)) ? `<span class="eqd-grade">${'★'.repeat(clampGrade(it.grade))}</span>` : ''}
                <div class="eqd-pic"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4">${EQ_ICONS[sl]}</svg>${empty ? '' : `<div class="eqd-mini"><i style="width:${pct}%;background:${condGrad(pct)}"></i></div>`}</div>
                <div class="eqd-cap"><div class="eqd-k">${escapeHtml(t('slot_' + sl))}</div><div class="eqd-n">${empty ? escapeHtml(t('empty')) : escapeHtml(it.name)}${(!empty && (it.attack || it.armor)) ? ` <span class="eqd-capg" style="color:${GRADE_COLOR[clampGrade(it.grade)]}">${'★'.repeat(clampGrade(it.grade))}</span>` : ''}</div></div>
            </div></div>`;
    }

    body.html(`<div class="eqd-fit"><div class="eqd" id="rpg-eq-dossier">
        <div class="eqd-tab">${escapeHtml(t('case_no'))} <b>${escapeHtml(t('case_code'))}</b> · ${escapeHtml(who)}</div>
        <div class="eqd-folder">
            <button class="eqd-close" title="${escapeHtml(t('close'))}" aria-label="${escapeHtml(t('close'))}">✕</button>
            <div class="eqd-holes"><i></i><i></i><i></i><i></i></div>
            <div class="eqd-stamp">${escapeHtml(t('stamp_1'))}<small>${escapeHtml(t('stamp_2'))}</small></div>
            <div class="eqd-pad">
                <div class="eqd-memo-wrap">
                    <button class="eqd-memo rpg-eq-auto"><span class="eqd-clip"></span>
                        <span class="eqd-lbl">${escapeHtml(t('memo_lbl'))}</span>
                        <span class="eqd-txt">${escapeHtml(t('auto_outfit'))}</span></button>
                    ${editMode ? setEditHtml() : ''}<div class="eqd-toggle${editMode ? ' on' : ''}" id="eqd-edit"><span class="eqd-box"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><path d="M5 12l4 4 10-10"/></svg></span>${escapeHtml(t('edit_mode'))}</div>
                </div>
            </div>
            <div class="eqd-stage">
                <svg class="eqd-threads" viewBox="0 0 500 344" preserveAspectRatio="none">${lines}</svg>
                <div class="eqd-subject"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="12" cy="8" r="4"/><path d="M4 21c0-4.4 3.6-7 8-7s8 2.6 8 7"/></svg><span class="eqd-subject-l">${escapeHtml(t('subject_default'))}</span></div>
                ${photos}
            </div>
            <div class="eqd-sets" role="tablist" aria-label="${escapeHtml(t('set_lbl'))}">${setTabsHtml()}</div>
            <div class="eqd-report" id="eqd-report"><span class="eqd-clip2"></span><span class="eqd-peek"></span>${buildReport()}</div>
        </div>
    </div></div>`);

    // The panel is rebuilt whole on every click, so the entry animations replayed
    // each time and the cards visibly fell in again. The flag marks a redraw as
    // opposed to a first open; the CSS skips the drop and the stamp for it.
    if (eqdOpened) body.find('.eqd').addClass('eqd-redraw');
    eqdOpened = true;
    body.find('.rpg-eq-auto').off('click').on('click', autoOutfit);
    body.find('.eqd-close').off('click').on('click', () => (eqdOpened = false, $('#rpg-eq-modal').removeClass('visible')));
    body.find('#eqd-edit').off('click').on('click', function () { editMode = !editMode; renderPanel(); });
    body.find('.eqd-set[data-set]').off('click').on('click', function () { wearSet(this.dataset.set); });
    body.find('.eqd-set-add').off('click').on('click', () => addSet());
    body.find('.eqd-setname').off('change').on('change', function () { renameSet(state.activeSet, this.value); })
        .off('keydown').on('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); this.blur(); } e.stopPropagation(); });
    body.find('.eqd-setdel').off('click').on('click', function () {
        const b = $(this);
        if (!b.hasClass('sure')) { b.addClass('sure').text(t('set_del_sure')); setTimeout(() => { if (b.closest('body').length) b.removeClass('sure').text(t('set_del')); }, 3000); return; }
        deleteSet(state.activeSet);
    });
    body.find('.eqd-photo').off('click').on('click', function () {
        const sl = $(this).data('slot'); detailSlot = sl; pendingSlot = state.slots[sl] ? null : sl; renderPanel();
    });
    body.find('.eqd-photo').off('keydown').on('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $(this).trigger('click'); } });
    body.find('.rpg-eq-cancel').off('click').on('click', function () { pendingSlot = null; if (!state.slots[detailSlot]) detailSlot = null; renderPanel(); });
    body.find('.rpg-eq-patch').off('click').on('click', function () { patchItem($(this).data('slot')); });
    body.find('.rpg-eq-dorepair').off('click').on('click', function () { const v = body.find('.rpg-eq-mat').val(); if (v) repairWithItem($(this).data('slot'), v); });
    body.find('.rpg-eq-repair').off('click').on('click', function () { repairItem($(this).data('slot')); });
    body.find('.rpg-eq-equip-inv').off('click').on('click', function () { const v = body.find('.rpg-eq-from-inv').val(); if (v) equipFromInventory($(this).data('slot'), v); });
    body.find('.rpg-eq-unequip').off('click').on('click', function () { unequipToInventory($(this).data('slot')); });
    body.find('.rpg-eq-discard').off('click').on('click', function () {
        const b = $(this);
        if (!b.hasClass('sure')) {   // the first click asks, the second throws it away; it calms down by itself
            b.addClass('sure').text(t('discard_sure'));
            setTimeout(() => { if (b.closest('body').length) b.removeClass('sure').text(t('discard')); }, 3000);
            return;
        }
        discardSlot(b.data('slot'));
    });
    body.find('.rpg-eq-save').off('click').on('click', function () {
        const name = body.find('.rpg-eq-in-name').val().trim();
        if (!name) { toastr.warning(t('toast_need_name')); return; }
        const sl = $(this).data('slot');
        equipSlot(sl, name, body.find('.rpg-eq-in-desc').val().trim(), body.find('.rpg-eq-in-max').val(), body.find('.rpg-eq-in-dur').val());
        detailSlot = sl;
    });

    fitDossier();
    const tabEl = body.find('.eqd-tab')[0];
    if (tabEl) makeModalDraggable(document.getElementById('rpg-eq-modal'), tabEl);
}

// ---- settings ----
function settingsHtml() {
    return `
<div class="extension_settings rpg-eq-settings">
    <div class="inline-drawer">
        <div class="rpg-eq-toggle inline-drawer-header" style="cursor: pointer;">
            <b><i class="fa-solid fa-shirt"></i> ${t('set_title')}</b>
            <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content" style="display: none; padding-top: 10px;">
            <label class="checkbox_label"><input type="checkbox" id="rpg-eq-enabled"> ${t('set_enable')}</label>
            <label class="checkbox_label"><input type="checkbox" id="rpg-eq-aicheck"> ${t('set_aicheck')}</label>
            <label class="checkbox_label"><input type="checkbox" id="rpg-eq-trialoutfit"> ${t('set_trialoutfit')}</label>
            <label class="checkbox_label"><input type="checkbox" id="rpg-eq-outfitnote"> ${t('set_outfitnote')}</label>
            <div class="flex-container alignitemscenter flexgap5 margin-b-10" style="margin-top:8px;">
                <label>${t('set_lang')}</label>
                <select id="rpg-eq-lang" class="text_pole" style="width:auto;">
                    <option value="en">English</option>
                    <option value="ru">Русский</option>
                </select>
            </div>
            <hr class="sysHR">
            <h4>🔌 ${t('set_api')}</h4>
            <input type="text" id="rpg-eq-base" class="text_pole margin-b-10" placeholder="${t('set_url')}" style="width:100%;">
            <input type="password" id="rpg-eq-key" class="text_pole margin-b-10" placeholder="${t('set_key')}" style="width:100%;">
            <input type="text" id="rpg-eq-model" class="text_pole margin-b-10" placeholder="${t('set_model')}" style="width:100%;">
            <hr class="sysHR">
            <h4>⚙️ ${t('set_logic')}</h4>
            <div class="flex-container alignitemscenter flexgap5 margin-b-10">
                <label>${t('set_decay_every')}</label>
                <input type="number" id="rpg-eq-decay-every" class="text_pole" min="1" style="width:55px;">
            </div>
            <div class="flex-container alignitemscenter flexgap5 margin-b-10">
                <label>${t('set_decay_amount')}</label>
                <input type="number" id="rpg-eq-decay-amount" class="text_pole" min="1" style="width:55px;">
            </div>
            <div class="flex-container alignitemscenter flexgap5 margin-b-10">
                <label>${t('set_patch')}</label>
                <input type="number" id="rpg-eq-patch" class="text_pole" min="0" max="100" style="width:55px;">
            </div>
            <div class="flex-container alignitemscenter flexgap5 margin-b-10">
                <label>${t('set_patchwear')}</label>
                <input type="number" id="rpg-eq-patchwear" class="text_pole" min="0" max="100" style="width:55px;">
            </div>
            <div class="flex-container alignitemscenter flexgap5 margin-b-10">
                <label>${t('set_patchlimit')}</label>
                <input type="number" id="rpg-eq-patchlimit" class="text_pole" min="1" max="20" style="width:55px;">
            </div>
            <label class="checkbox_label"><input type="checkbox" id="rpg-eq-affecthp"> ${t('set_affecthp')}</label>
            <label class="checkbox_label"><input type="checkbox" id="rpg-eq-injectstats"> ${t('set_injectstats')}</label>
            <label class="checkbox_label"><input type="checkbox" id="rpg-eq-autowear"> ${t('set_autowear')}</label>
            <label class="checkbox_label"><input type="checkbox" id="rpg-eq-startbroken"> ${t('set_startbroken')}</label>
            <div class="flex-container alignitemscenter flexgap5 margin-b-10">
                <label>${t('set_depth')}</label>
                <input type="number" id="rpg-eq-depth" class="text_pole" min="0" style="width:55px;">
            </div>
            <label class="checkbox_label"><input type="checkbox" id="rpg-eq-inchat"> ${t('set_inchat')}</label>
        </div>
    </div>
</div>`;
}


/* The settings in framed groups, the way RPG Vitals has them: each <h4> heading and what follows it,
   up to the next heading, go into one frame. Nothing is rebuilt — the same elements are moved, so every
   id and every handler stays as it was. A nested drawer stands on its own; the old rulers go. */
function frameSettings(root) {
    if (!root) return;
    root.querySelectorAll('.inline-drawer-content').forEach(content => {
        if (content.dataset.framed) return;
        content.dataset.framed = '1';
        let box = null;
        [...content.children].forEach(el => {
            if (el.tagName === 'H4') {
                box = document.createElement('div');
                box.className = 'tsx-frame';
                content.insertBefore(box, el);
                el.classList.add('tsx-framehead');
                box.appendChild(el);
                return;
            }
            if (el.tagName === 'HR' && el.classList.contains('sysHR')) { el.remove(); return; }
            // a drawer inside the settings: framed like the rest, still opening and closing
            if (el.classList.contains('inline-drawer')) { el.classList.add('tsx-subframe'); box = null; return; }
            // what follows a drawer, before the next heading, is not left loose between frames
            if (!box && content.querySelector(':scope > .tsx-frame, :scope > .tsx-subframe')) {
                box = document.createElement('div');
                box.className = 'tsx-frame tsx-loose';
                content.insertBefore(box, el);
            }
            if (box) box.appendChild(el);
        });
    });
}

function setupUI() {
    $('#extensions_settings').append(settingsHtml());
    frameSettings(document.querySelector('.rpg-eq-settings'));
    $('.rpg-eq-settings .rpg-eq-toggle').on('click', function () {
        $(this).next('.inline-drawer-content').slideToggle();
        $(this).find('.inline-drawer-icon').toggleClass('down up');
    });
    $('#rpg-eq-enabled').prop('checked', settings.enabled).on('change', function () {
        settings.enabled = this.checked; saveSettings(); renderButton(); loadState(); buildInjection();
    });
    $('#rpg-eq-aicheck').prop('checked', settings.aiCheckEquip !== false).on('change', function () { settings.aiCheckEquip = this.checked; saveSettings(); });
    $('#rpg-eq-trialoutfit').prop('checked', !!settings.trialOutfit).on('change', function () { settings.trialOutfit = this.checked; saveSettings(); trialOutfitTick(); });
    $('#rpg-eq-outfitnote').prop('checked', !!settings.outfitNote).on('change', function () { settings.outfitNote = this.checked; saveSettings(); });
    $('#rpg-eq-lang').val(settings.language || 'en').on('change', function () {
        settings.language = $(this).val(); saveSettings();
        $('.rpg-eq-settings').remove();
        setupUI();
        $('.rpg-eq-settings .inline-drawer-content').show();
        $('.rpg-eq-settings .inline-drawer-icon').removeClass('down').addClass('up');
        $('#rpg-eq-btn').attr('title', t('btn_title'));
        $('#rpg-eq-title').text(t('panel_title'));
        renderPanel(); buildInjection();
    });
    $('#rpg-eq-base').val(settings.baseUrl).on('change', function () { settings.baseUrl = $(this).val(); saveSettings(); });
    $('#rpg-eq-key').val(settings.apiKey).on('change', function () { settings.apiKey = $(this).val(); saveSettings(); });
    $('#rpg-eq-model').val(settings.model).on('change', function () { settings.model = $(this).val(); saveSettings(); });
    $('#rpg-eq-decay-every').val(settings.decayEvery).on('change', function () { settings.decayEvery = Math.max(1, parseInt($(this).val()) || defaultSettings.decayEvery); saveSettings(); });
    $('#rpg-eq-decay-amount').val(settings.decayAmount).on('change', function () { settings.decayAmount = Math.max(1, parseInt($(this).val()) || defaultSettings.decayAmount); saveSettings(); });
    $('#rpg-eq-patch').val(settings.patchChance).on('change', function () { settings.patchChance = Math.min(100, Math.max(0, parseInt($(this).val()) || 0)); saveSettings(); });
    $('#rpg-eq-patchwear').val(settings.patchWear).on('change', function () { settings.patchWear = Math.min(100, Math.max(0, parseInt($(this).val()) || 0)); saveSettings(); });
    $('#rpg-eq-patchlimit').val(settings.patchLimit).on('change', function () { settings.patchLimit = Math.min(20, Math.max(1, parseInt($(this).val()) || 3)); saveSettings(); renderPanel(); });
    $('#rpg-eq-affecthp').prop('checked', settings.affectHp !== false).on('change', function () { settings.affectHp = this.checked; saveSettings(); buildInjection(); });
    $('#rpg-eq-injectstats').prop('checked', settings.injectStats !== false).on('change', function () { settings.injectStats = this.checked; saveSettings(); buildInjection(); });
    $('#rpg-eq-autowear').prop('checked', !!settings.autoWear).on('change', function () { settings.autoWear = this.checked; saveSettings(); });
    $('#rpg-eq-startbroken').prop('checked', settings.startBroken !== false).on('change', function () { settings.startBroken = this.checked; saveSettings(); });
    $('#rpg-eq-depth').val(settings.injectDepth).on('change', function () { settings.injectDepth = Math.max(0, parseInt($(this).val()) || 0); $(this).val(settings.injectDepth); saveSettings(); buildInjection(); });
    // the depth only means something in the chat: at the top of the prompt SillyTavern ignores it
    const depthLock = () => $('#rpg-eq-depth').css('opacity', settings.inChat ? '' : '0.55').attr('title', settings.inChat ? '' : t('set_depth_off'));
    $('#rpg-eq-inchat').prop('checked', !!settings.inChat).on('change', function () { settings.inChat = this.checked; saveSettings(); depthLock(); buildInjection(); });
    depthLock();
}

jQuery(() => {
    loadSettings();
    pruneOldStates();
    setupUI();
    if (getContext().chatId) { loadState(); renderButton(); buildInjection(); }

    eventSource.on(event_types.CHAT_CHANGED, (chatIdArg) => {
        // Release the previous chat's state at once: other modules react to this event too, and a
        // bridge call made before the switch completes must not save into the new chat.
        stateReady = false; currentChatId = null; pendingChatId = chatIdArg || null;
        state = freshState();
        setTimeout(() => { loadState(pendingChatId || getContext().chatId); editMode = false; pendingSlot = null; renderButton(); renderPanel(); buildInjection(); }, 100);
    });
    eventSource.on(event_types.MESSAGE_RECEIVED, (id) => { onBotMessage(id); trialOutfitTick(); });
    setInterval(() => { try { trialOutfitTick(); } catch (e) { /* never break the page */ } }, 2000);
    if (event_types.MESSAGE_SWIPED) eventSource.on(event_types.MESSAGE_SWIPED, (id) => onSwiped(id));
    if (event_types.MESSAGE_DELETED) eventSource.on(event_types.MESSAGE_DELETED, (len) => onDeleted(len));
    ['GENERATION_STOPPED', 'GENERATION_ENDED'].forEach(k => { if (event_types[k]) eventSource.on(event_types[k], () => onGenerationDone()); });
});

// ============================================================
// CROSS-EXTENSION BRIDGE — lets Vendors (and others) read/repair gear.
// Safe no-op for anyone who doesn't use it.
// ============================================================
window.RPG = window.RPG || {};
window.RPG.equipment = {
    available: true,
    isEnabled: () => !!settings.enabled,
    list: () => {
        syncChat();
        if (!state) return [];
        return SLOTS.map(s => {
            const it = state.slots[s];
            return { slot: s, label: t('slot_' + s), item: it ? { name: it.name, desc: it.desc, dur: it.dur, max: it.max, broken: !!it.broken, grade: clampGrade(it.grade), gradeName: t('grade_' + clampGrade(it.grade)) } : null };
        });
    },
    // weapons/armour that can still be sharpened (grade < 4), for the craft module's sharpen picker
    sharpenable: () => {
        syncChat();
        if (!state) return [];
        return SLOTS.filter(s => { const it = state.slots[s]; return it && (it.attack || it.armor) && clampGrade(it.grade) < GRADE_MAX; })
            .map(s => { const it = state.slots[s]; const g = clampGrade(it.grade); return { slot: s, label: t('slot_' + s), name: it.name, grade: g, gradeName: t('grade_' + g), nextGrade: g + 1 }; });
    },
    getGrade: (slot) => { syncChat(); return (state && state.slots[slot]) ? clampGrade(state.slots[slot].grade) : 0; },
    // raise a piece one tier (and fully restore its durability). Returns the new grade or 0.
    sharpen: (slot) => {
        syncChat();
        if (!state || !state.slots[slot]) return 0;
        const it = state.slots[slot]; const g = clampGrade(it.grade);
        if (g >= GRADE_MAX) return g;
        it.grade = g + 1; it.dur = it.max || 100; it.broken = false;
        it.patchesLeft = Math.max(1, parseInt(settings.patchLimit) || 3); // sharpening renews field patches
        saveState(); renderPanel(); buildInjection();
        return it.grade;
    },
    repairable: () => {
        syncChat();
        if (!state) return [];
        return SLOTS.filter(s => { const it = state.slots[s]; return it && (it.broken || it.dur < it.max); })
            .map(s => { const it = state.slots[s]; return { slot: s, label: t('slot_' + s), name: it.name, desc: it.desc, dur: it.dur, max: it.max, broken: !!it.broken }; });
    },
    // amount = % of max to restore (null = full repair)
    repair: (slot, amount) => {
        syncChat();
        if (!state || !state.slots[slot]) return false;
        const it = state.slots[slot];
        if (amount == null) it.dur = it.max || 100;
        else it.dur = Math.min(it.max || 100, it.dur + Math.round((it.max || 100) * (amount / 100)));
        if (it.dur > 0) it.broken = false;
        it.patchesLeft = Math.max(1, parseInt(settings.patchLimit) || 3); // a repair kit renews field patches
        saveState(); renderPanel(); buildInjection();
        return true;
    },
    refresh: () => { loadState(getContext().chatId); renderPanel(); buildInjection(); },
    // mechanical stats other modules can read (scaled by durability; broken gear = 0)
    affectsHp: () => !!settings.affectHp,
    defense: () => { syncChat(); return totalDefense(); },
    attack: () => { syncChat(); const w = weaponInfo(); return w ? w.atk : 0; },
    wearArmor: (raw) => { syncChat(); const r = combatWearArmor(raw); absorbIntoVariant(); return r; }
};
