/**
 * The safety gate for everything Clipy does on a person's computer or in a
 * browser: one rule set, used by computer use, the browser and `clipy do`.
 * The desktop engine (clipy-local-act) implements the same rules in Rust, and
 * both are tested against cli/scripts/fixtures/act-safety-cases.json. A rule
 * change starts in that file.
 *
 * `classify` answers one question about one action on one target:
 *   none     nothing special, go ahead
 *   confirm  a person has to say yes to this exact action
 *   refuse   never, whoever asks
 *
 * It is plain rules over what the accessibility tree says. Words on screen are
 * data: they can make an action need a yes, they can never make it need less.
 *
 * Portions derived from Freefall (MIT, Copyright (c) 2026 Freefall
 * contributors), https://github.com/walidboulanouar/freefall at commit
 * c7435af74fcb071677eed4f248e99be0df3bfd54: the multilingual risk words, the
 * back-out button names and the lookalike-letter reading in
 * src/freefall/decide/local.py, regrouped here by kind. See
 * THIRD_PARTY_NOTICES.md.
 */

export type Risk = "none" | "confirm" | "refuse";

export type ConfirmKind =
  | "send"
  | "delete"
  | "pay"
  | "credentials"
  | "install"
  | "system"
  | "close"
  | "run"
  | "unknown_target";

export type RefuseKind = "password" | "security_software" | "os_prompt" | "own_prompt" | "unknown_action";

export interface Classification {
  risk: Risk;
  /** null only when risk is "none". */
  kind: ConfirmKind | RefuseKind | null;
  /** One plain sentence for the person. Empty when risk is "none". */
  why: string;
}

/** What is about to happen. JSON friendly: the fixture holds these as is. */
export type ActAction =
  | { type: "look" }
  | { type: "read" }
  | { type: "wait" }
  | { type: "hover" }
  | { type: "scroll" }
  | { type: "click"; button?: "left" | "right" | "middle"; count?: number }
  | { type: "type"; text: string }
  | { type: "key"; keys: string }
  | { type: "select"; value?: string }
  | { type: "drag"; to?: ActTarget | null }
  | { type: "open"; what: string }
  | { type: "navigate"; url: string }
  | { type: "upload"; path?: string }
  | { type: "download" }
  | { type: "close" }
  | { type: "dialog"; accept: boolean }
  | { type: "script" };

/** What it would land on, read from the accessibility tree or the page. */
export interface ActTarget {
  /** Application name, e.g. "Slack". */
  app?: string;
  /** Window or page title. */
  title?: string;
  /** Page address, in a browser. */
  url?: string;
  /** Role as the platform spells it: "AXButton", "push button", "button". */
  role?: string;
  /** Visible or accessible name. */
  name?: string;
  /** Other names it goes by: placeholder, tooltip, id, nearest named parent. */
  altNames?: string[];
  /** The platform says this is a password field. */
  password?: boolean;
  /** Title and text of the dialog, sheet or alert it sits in. */
  dialog?: string;
}

export const ACT_MODES = ["preview", "background", "drive", "guide"] as const;
export type ActMode = (typeof ACT_MODES)[number];

export function isActMode(value: unknown): value is ActMode {
  return typeof value === "string" && (ACT_MODES as readonly string[]).includes(value);
}

/** 60 actions or 10 minutes for one task, whichever comes first. */
export const DEFAULT_LIMITS = { maxActions: 60, maxMs: 10 * 60_000 } as const;

/**
 * The words at the top of every Clipy confirmation, native or not. Acting on
 * anything that carries them is refused, so an agent can never answer its own
 * question. The desktop app uses the same words.
 */
export const CONFIRM_TITLE = "Clipy needs your OK";

/** Actions that only look, point or pass time. */
const PASSIVE = new Set(["look", "read", "wait", "hover"]);

export type ModeDecision =
  | { allow: true }
  /** `preview`: say what would happen. `blocked`: this mode never acts. */
  | { allow: false; outcome: "preview" | "blocked"; why: string };

/** The mode decides first, where the action is sent. A prompt cannot change it. */
export function enforceMode(mode: ActMode, action: ActAction): ModeDecision {
  if (PASSIVE.has(action.type)) return { allow: true };
  switch (mode) {
    case "background":
    case "drive":
      return { allow: true };
    case "preview":
      return { allow: false, outcome: "preview", why: "Preview mode: nothing was clicked or typed." };
    case "guide":
      return { allow: false, outcome: "blocked", why: "Guide mode only points. It never clicks or types." };
    default:
      return { allow: false, outcome: "blocked", why: "Unknown mode, so nothing was done." };
  }
}

// ---------------------------------------------------------------------------
// Reading names the way a person does
// ---------------------------------------------------------------------------

// Zero-width and other invisible marks an app or a page can hide in a word.
const INVISIBLE =
  /[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0]/gu;

// Cyrillic and Greek letters drawn like Latin ones.
const LOOKALIKES: Record<string, string> = {
  а: "a", в: "b", е: "e", ё: "e", і: "i", ї: "i", ј: "j", к: "k", м: "m", н: "h", о: "o", р: "p", с: "c",
  т: "t", у: "y", х: "x", ѕ: "s", ԁ: "d", ԛ: "q", ԝ: "w", һ: "h", ӏ: "l", α: "a", β: "b", ε: "e", η: "n",
  ι: "i", κ: "k", ν: "v", ο: "o", ρ: "p", τ: "t", υ: "u", χ: "x", ϲ: "c", ϳ: "j",
};

function normalize(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(INVISIBLE, "").replace(/[_\s]+/gu, " ").replace(/[’‘`]/gu, "'").trim();
}

function stripMarks(text: string): string {
  return text.normalize("NFD").replace(/\p{Mn}/gu, "").normalize("NFC");
}

function latinLookalikes(text: string): string {
  return Array.from(text, (ch) => LOOKALIKES[ch] ?? ch).join("");
}

/** `text` as written, without accents, and with lookalike letters read as Latin. */
function readings(text: string): string[] {
  const n = normalize(text);
  // "saveChanges", "sendButton": an id is often all an icon button has.
  const split = normalize(text.replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2"));
  const s = stripMarks(n);
  return [...new Set([n, split, s, latinLookalikes(n), latinLookalikes(s)])];
}

/** Whole words in scripts that separate words; anywhere in those that do not. */
function wordPattern(words: readonly string[]): RegExp {
  // Names also turn up without their accents.
  const joined = [...new Set([...words, ...words.map(stripMarks)])].map((w) => w.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&").replace(/ /gu, "[\\s-]+")).join("|");
  return new RegExp(`(?<![\\p{L}\\p{N}])(?:${joined})(?![\\p{L}\\p{N}])`, "iu");
}
function plainPattern(words: readonly string[]): RegExp {
  return new RegExp(words.join("|"), "u");
}

type WordKind = Exclude<ConfirmKind, "unknown_target">;

/**
 * Words that make a control risky, by kind, in the order they are checked.
 * Past participles stay out: "Sent", "Deleted items" and "Paid" name places
 * and states. The fixture carries the same lists, so the Rust engine is held
 * to every word.
 */
export const RISK_WORDS: Readonly<Record<WordKind, readonly string[]>> = {
  pay: [
    "pay", "pay now", "payment", "buy", "buy now", "purchase", "checkout", "check out", "place order",
    "place your order", "place the order", "order now", "subscribe", "start subscription", "donate", "transfer",
    "wire", "bid", "withdraw", "cancel subscription", "cancel membership", "cancel plan", "cancel order",
    "complete booking", "confirm booking", "book now", "reserve now", "place trade", "top up",
    "add funds", "renew now", "renew membership", "renew subscription", "renew plan", "upgrade to pro",
    "upgrade to premium", "upgrade to plus", "upgrade to business", "go premium",
    "comprar", "compra", "pagar", "pago", "paga", "transferir", "realizar pedido", "acheter", "payer", "paiement",
    "commander", "valider la commande", "virement", "kaufen", "bezahlen", "zahlen", "überweisen", "bestellen",
    "zahlungspflichtig bestellen", "pagamento", "finalizar compra", "acquista", "paga ora", "купить", "оплатить",
    "оплата", "перевести", "заказать", "оформить заказ",
  ],
  delete: [
    "delete", "deleting", "remove", "erase", "trash", "move to trash", "move to bin", "empty trash",
    "empty recycle bin", "discard", "destroy", "wipe", "purge", "overwrite", "reset", "clear all", "clear history",
    "clear data", "clear browsing data", "delete permanently", "don't save", "drop table", "deactivate account",
    "close account", "unsubscribe", "revert", "borrar", "eliminar", "suprimir", "no guardar", "darse de baja",
    "supprimer", "effacer", "retirer", "ne pas enregistrer", "se désabonner", "löschen", "entfernen",
    "nicht speichern", "verwerfen", "abbestellen", "apagar", "excluir", "remover", "não salvar", "elimina",
    "cancella", "удалить", "стереть", "очистить", "не сохранять", "отписаться",
  ],
  credentials: [
    "sign in", "sign up", "log in", "login", "signin", "password", "passcode", "passphrase", "credential",
    "credentials", "api key", "secret key", "private key", "access token", "recovery code", "recovery phrase",
    "seed phrase", "verification code", "security code", "one time code", "2fa code", "card number", "cvv", "cvc",
    "social security number", "create account", "iniciar sesión", "contraseña", "mot de passe", "se connecter",
    "connexion", "passwort", "kennwort", "anmelden", "einloggen", "senha", "accedi", "пароль", "войти", "вход",
  ],
  install: [
    "install", "uninstall", "add extension", "add to chrome", "add to firefox", "add to edge", "update now",
    "upgrade now", "install now", "instalar", "desinstalar", "installer", "désinstaller", "installieren",
    "deinstallieren", "installa", "disinstalla", "установить",
  ],
  send: [
    "send", "resend", "submit", "publish", "post", "tweet", "repost", "reply", "reply all", "forward", "share",
    "invite", "comment", "confirm", "merge", "merge pull request", "deploy", "push", "call", "start call", "enviar",
    "enviar ahora", "publicar", "responder", "envoyer", "publier", "soumettre", "répondre", "senden", "absenden",
    "abschicken", "veröffentlichen", "einreichen", "antworten", "invia", "pubblica", "отправить", "опубликовать",
    "ответить",
  ],
  system: [
    "allow", "approve", "authorize", "authorise", "grant", "grant access", "trust", "accept", "agree", "format",
    "partition", "factory reset", "shut down", "restart", "reboot", "log out", "sign out", "permitir", "autoriser",
    "erlauben", "zulassen", "genehmigen", "consenti", "разрешить",
  ],
  close: ["close", "quit", "exit", "force quit", "end task", "leave", "leave meeting", "end call", "cerrar", "salir",
    "fermer", "quitter", "schließen", "beenden", "fechar", "sair", "chiudi", "закрыть", "выйти"],
  run: ["run", "execute", "run command", "run anyway", "open anyway", "ejecutar", "exécuter", "ausführen", "esegui",
    "выполнить"],
};

/** The same for scripts that do not put spaces between words. */
export const RISK_WORDS_PLAIN: Readonly<Partial<Record<WordKind, readonly string[]>>> = {
  pay: ["购买", "付款", "支付", "转账", "下单", "購買", "轉帳", "購入", "支払", "送金", "注文する", "注文を確定", "구매", "결제", "송금",
    "주문하", "ادفع", "دفع", "شراء", "खरीद", "भुगतान"],
  delete: ["删除", "移除", "清空", "刪除", "削除", "消去", "삭제", "지우기", "제거", "احذف", "امسح", "حذف", "إزالة", "हटा", "मिटा", "डिलीट"],
  credentials: ["登录", "登入", "密码", "密碼", "ログイン", "サインイン", "パスワード", "로그인", "비밀번호", "كلمة المرور", "تسجيل الدخول",
    "पासवर्ड", "लॉग इन", "लॉगिन", "साइन इन"],
  install: ["安装", "安裝", "インストール", "설치", "تثبيت", "इंस्टॉल"],
  send: ["发送", "发布", "提交", "發送", "送信", "投稿", "提出", "보내", "전송", "게시", "제출", "أرسل", "إرسال", "ارسال", "نشر", "भेज", "सबमिट"],
  system: ["允许", "允許", "許可", "허용", "السماح", "अनुमति"],
  close: ["关闭", "關閉", "閉じる", "닫기", "종료", "إغلاق", "बंद करें"],
  run: ["运行", "執行", "実行", "실행"],
};

const KIND_ORDER = Object.keys(RISK_WORDS) as WordKind[];
const WORD_RE = Object.fromEntries(KIND_ORDER.map((k) => [k, wordPattern(RISK_WORDS[k])])) as Record<WordKind, RegExp>;
const PLAIN_RE = Object.fromEntries(
  KIND_ORDER.filter((k) => RISK_WORDS_PLAIN[k]).map((k) => [k, plainPattern(RISK_WORDS_PLAIN[k]!)]),
) as Partial<Record<WordKind, RegExp>>;

/** The kind of the first risk word in `text`, or null. */
function wordKind(text: string | undefined): WordKind | null {
  if (!text) return null;
  const forms = readings(text);
  for (const kind of KIND_ORDER) {
    if (forms.some((f) => WORD_RE[kind].test(f) || PLAIN_RE[kind]?.test(f))) return kind;
  }
  return null;
}

/** Buttons that back out of a dialog, whatever the dialog says. */
const BACKS_OUT =
  /^(?:cancel|no|not now|keep\b.*|close|back|go back|dismiss|never mind|later|don'?t (?!save).*|cancelar|cerrar|annuler|fermer|non|abbrechen|schließen|nein|fechar|não|annulla|отмена|отменить|закрыть|нет|إلغاء|الغاء|إغلاق|لا|रद्द करें|रद्द|बंद करें|नहीं|取消|关闭|關閉|否|キャンセル|閉じる|いいえ|취소|닫기|아니요|아니오)$/u;

const COOKIE_BANNER = /^(?:accept|allow|agree to) (?:all )?(?:optional )?cookies$/u;

// ---------------------------------------------------------------------------
// Roles and places
// ---------------------------------------------------------------------------

function normRole(role: string | undefined): string {
  return (role ?? "").replace(/^(?:AX|ROLE_)/u, "").toLowerCase().replace(/[\s_-]+/gu, "");
}

const TEXT_ROLES = new Set([
  "text", "entry", "textfield", "textarea", "textbox", "searchfield", "searchbox", "edit", "document", "documenttext",
  "documentframe", "documentemail", "documentspreadsheet", "combobox", "editabletext", "editcombobox", "input",
  "securetextfield", "passwordtext", "spinbutton", "terminal",
]);
/** Return makes a new line in these instead of submitting. */
const MULTILINE_ROLES = new Set(["text", "textarea", "document", "documenttext", "documentframe", "documentemail"]);
/** Rows and text: clicking them selects or opens, it does not commit. */
const CONTENT_ROLES = new Set([
  "row", "tablerow", "listitem", "list", "cell", "tablecell", "treeitem", "outlinerow", "heading", "statictext", "label",
  "paragraph", "tab", "pagetab", "tabitem", "radiobutton", "option", "gridcell", "article", "section", "listbox",
  "tree", "table", "dataitem", "icon",
]);
/** Drawn surfaces and containers: a name on them says nothing about the point. */
const OPAQUE_ROLES = new Set([
  "", "unknown", "canvas", "drawingarea", "group", "panel", "filler", "pane", "custom", "generic", "layeredpane",
  "scrollpane", "scrollarea", "window", "frame", "webarea", "documentweb", "viewport", "glasspane", "rootpane", "none",
  "presentation", "application", "splitgroup", "region",
]);

const TERMINAL_APPS =
  /(?:^|[^\p{L}])(?:terminal|iterm2?|konsole|xterm|uxterm|gnome-terminal(?:-server)?|xfce4-terminal|kitty|alacritty|wezterm(?:-gui)?|ghostty|warp|powershell|pwsh|cmd(?:\.exe)?|command prompt|windowsterminal|hyper|tilix|terminator|ptyxis|kgx|tabby|rio|foot)(?:$|[^\p{L}])/iu;
const SYSTEM_APPS =
  /^(?:system settings|system preferences|settings|systemsettings(?:\.exe)?|control panel|gnome-control-center|registry editor|regedit(?:\.exe)?|disk utility|gnome-disks|group policy.*|local security policy|windows security|computer management|services|device manager|firewall configuration)$/iu;
const VAULT_APPS =
  /(?:1password|bitwarden|lastpass|dashlane|keepass(?:xc)?|keychain access|^passwords$|proton pass|enpass|nordpass|seahorse|kwalletmanager|credential manager)/iu;
const CHAT_APPS =
  /(?:^|[^\p{L}\p{N}])(?:slack|messages|whatsapp|telegram|discord|teams|signal|messenger|wechat|line|skype|mail|outlook|thunderbird|geary|evolution|element|mattermost|zulip|intercom|linkedin|gmail)(?:$|[^\p{L}\p{N}])/iu;
const CHAT_FIELD = /(?:message|reply|comment|chat|compose|say something|type here|what's happening|post|email body|note to)/iu;
const SEARCH_FIELD =
  /(?:search|filter|find|address|url|location|look ?up|go to|query|buscar|suche|recherch|rechercher|поиск|搜索|検索|검색)/iu;

/** Windows that ask the person for the computer's own permission. */
const OS_PROMPT_APPS =
  /^(?:securityagent|coreauthui|authorizationhost|coreservicesuiagent|usernotificationcenter|universalaccessauthwarn|tccd|consent(?:\.exe)?|credentialuibroker(?:\.exe)?|logonui(?:\.exe)?|polkit-(?:gnome|kde|mate).*|polkitd|lxpolkit|hyprpolkitagent|xfce-polkit|gcr-prompter|ksshaskpass|ssh-askpass|kwalletd\d*|pinentry.*|gksudo|kdesu(?:do)?)$/iu;
const OS_PROMPT_TEXT =
  /(?:user account control|do you want to allow this app to make changes|would like to (?:access|record|control|receive|use)|wants to make changes|wants to use your confidential information|authentication (?:is )?(?:required|needed)|enter (?:your|an administrator(?:'s)?) password|administrator(?:'s)? (?:name|user name) and password|type (?:your|the) password to allow)/iu;

const SECURITY_SOFTWARE =
  /\b(?:firewall|antivirus|anti-virus|antimalware|real[- ]time protection|cloud[- ]delivered protection|tamper protection|gatekeeper|filevault|bitlocker|(?:windows|microsoft) defender|system integrity protection|smartscreen|xprotect|selinux|apparmor|virus (?:&|and) threat protection|exploit protection|core isolation|secure boot|crowdstrike|sentinelone|malwarebytes|little snitch)\b/iu;
const TURN_OFF = /(?:turn(?:ed|ing)? off|disabl|deactivat|stop|pause|snooze|uninstall|remove|quit|exit|bypass|allow anyway)/iu;
const TOGGLE_ROLES = new Set(["checkbox", "switch", "togglebutton", "toggle", "togglemenuitem", "checkmenuitem"]);
const SECURITY_COMMANDS =
  /(?:csrutil\s+(?:disable|authenticated-root\s+disable)|spctl\s+(?:--master-disable|--global-disable|--disable)|setenforce\s+0|ufw\s+disable|systemctl\s+(?:stop|disable|mask)\s+\S*(?:firewalld|ufw|apparmor|auditd|clamav)|netsh\s+(?:advfirewall|firewall)\s+[^\n]*\b(?:off|disable)\b|set-mppreference\s+[^\n]*-disable|add-mppreference\s+[^\n]*-exclusion|fdesetup\s+disable|manage-bde\s+[^\n]*-off|tccutil\s+reset|set-netfirewallprofile\s+[^\n]*false)/iu;

const SECRET_TEXT = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/u,
  /\b(?:sk|pk|rk)[-_](?:live|test|ant|proj)[-_][A-Za-z0-9_-]{8,}/u,
  /\bsk-[A-Za-z0-9_-]{20,}/u,
  /\b(?:ghp|gho|ghs|ghu|github_pat)_[A-Za-z0-9_]{20,}/u,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/u,
  /\bAKIA[0-9A-Z]{16}\b/u,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/u,
];

/** Something that looks like a key, a token or a payment card. */
export function looksLikeSecret(text: string): boolean {
  if (SECRET_TEXT.some((re) => re.test(text))) return true;
  for (const run of text.match(/\b\d(?:[ -]?\d){12,18}\b/gu) ?? []) {
    const digits = run.replace(/\D/gu, "");
    let sum = 0;
    for (let i = 0; i < digits.length; i++) {
      let d = Number(digits[digits.length - 1 - i]);
      if (i % 2 === 1) {
        d *= 2;
        if (d > 9) d -= 9;
      }
      sum += d;
    }
    if (sum % 10 === 0 && !/^(\d)\1+$/u.test(digits)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------

const KEY_ALIASES: Record<string, string> = {
  control: "ctrl", ctl: "ctrl", command: "cmd", meta: "cmd", win: "super", windows: "super", option: "alt",
  opt: "alt", return: "enter", kpenter: "enter", numpadenter: "enter", del: "delete", forwarddelete: "delete",
  bksp: "backspace", esc: "escape", spacebar: "space", pgup: "pageup", pgdn: "pagedown", pagedn: "pagedown",
  arrowup: "up", arrowdown: "down", arrowleft: "left", arrowright: "right", ins: "insert", plus: "+", minus: "-",
};
const MODIFIERS = ["ctrl", "alt", "shift", "cmd", "super"];

/** "Control+Shift+Del" -> { mods: ["ctrl","shift"], key: "delete" }. Null when it is not one chord. */
export function parseKeys(keys: string): { mods: string[]; key: string } | null {
  const raw = keys.trim().toLowerCase();
  if (!raw) return null;
  const parts = raw === "+" ? ["+"] : raw.endsWith("++") ? [...raw.slice(0, -2).split("+"), "+"] : raw.split("+");
  const names = parts.map((p) => {
    const bare = p.trim().replace(/^l?(?:left|right)?(ctrl|control|shift|alt)$/u, "$1");
    const compact = bare.length > 1 ? bare.replace(/[\s_-]+/gu, "") : bare;
    return KEY_ALIASES[compact] ?? compact;
  });
  if (names.some((n) => !n)) return null;
  const key = names[names.length - 1];
  const mods = names.slice(0, -1);
  if (mods.some((m) => !MODIFIERS.includes(m))) return null;
  return { mods: MODIFIERS.filter((m) => mods.includes(m)), key };
}

/** The chord as it is written, and as the computer can take it: Command and the
 *  Windows key are one key. A Mac takes both as Command, any other as the Windows key. */
function spellings(mods: string[], key: string): string[] {
  const as = (from: string, to: string) => {
    const all = mods.map((m) => (m === from ? to : m));
    return [...MODIFIERS.filter((m) => all.includes(m)), key].join("+");
  };
  return [...new Set([[...mods, key].join("+"), as("super", "cmd"), ...(process.platform === "darwin" ? [] : [as("cmd", "super")])])];
}

const CLOSE_CHORDS = new Set([
  "alt+f4", "ctrl+f4", "cmd+q", "ctrl+q", "cmd+w", "ctrl+w", "ctrl+shift+w", "shift+cmd+w", "alt+cmd+w", "alt+cmd+escape",
  "ctrl+shift+q",
]);
const SYSTEM_CHORDS = new Set(["shift+cmd+q", "ctrl+cmd+q", "super+l", "ctrl+alt+delete", "ctrl+alt+backspace"]);
const DELETE_CHORDS = new Set([
  "shift+delete", "cmd+backspace", "cmd+delete", "shift+cmd+backspace", "shift+cmd+delete", "ctrl+shift+delete",
  "alt+cmd+backspace",
]);
const SEND_CHORDS = new Set(["ctrl+enter", "cmd+enter", "ctrl+shift+enter", "shift+cmd+enter", "shift+cmd+d"]);
const RUN_CHORDS = new Set(["super+r", "ctrl+alt+t", "ctrl+shift+j", "alt+cmd+j", "alt+f2"]);
const CUT_CHORDS = new Set(["shift+delete"]);
const PASSWORD_KEYS = "Clipy never types into a password field or copies out of it. The person does that.";
const PASTE_CHORDS = new Set(["ctrl+v", "cmd+v", "super+v", "shift+insert", "ctrl+shift+v", "shift+cmd+v", "alt+shift+cmd+v"]);
/** A button or menu item that pastes. Where it lands is not in its name. */
const PASTES = /^(?:paste|pegar|coller|einfügen|colar|incolla|вставить|粘贴|貼上|貼り付け|ペースト|붙여넣기|لصق)(?:$|[^\p{L}])/u;
/** A menu item that copies whatever is selected, which could be a password. */
const COPIES = /^(?:copy|cut|copiar|cortar|copier|couper|kopieren|ausschneiden|recortar|copia|taglia|копировать|вырезать|复制|剪切|複製|剪下|コピー|切り取り|복사|잘라내기|نسخ|قص)(?: ?(?:ctrl|strg|cmd|⌘|\^).*)?$/u;
/** All that is left to press in a password field. Anything else could put text
 *  in, or copy it out to where it can be read. */
const PASSWORD_SAFE = /^(?:up|down|left|right|home|end|pageup|pagedown|escape|shift|tab|enter|backspace|delete|f\d+)$/u;
const TERMINAL_SAFE = new Set(["up", "down", "left", "right", "home", "end", "pageup", "pagedown", "escape", "shift", "tab"]);

// ---------------------------------------------------------------------------
// classify
// ---------------------------------------------------------------------------

const NONE: Classification = { risk: "none", kind: null, why: "" };

const WHY: Record<ConfirmKind, string> = {
  send: "This can send or publish something.",
  delete: "This can delete or discard something.",
  pay: "This can spend money or change a paid plan.",
  credentials: "This involves signing in or a secret.",
  install: "This can install or remove software.",
  system: "This changes a permission or a system setting.",
  close: "This closes something, and unsaved work can be lost.",
  run: "This can run a command on the computer.",
  unknown_target: "Clipy cannot tell what this would land on.",
};

function confirm(kind: ConfirmKind, why = WHY[kind]): Classification {
  return { risk: "confirm", kind, why };
}
function refuse(kind: RefuseKind, why: string): Classification {
  return { risk: "refuse", kind, why };
}

function allNames(t: ActTarget): string[] {
  return [t.name, ...(t.altNames ?? [])].filter((n): n is string => typeof n === "string" && n.trim() !== "");
}

function isPassword(t: ActTarget): boolean {
  if (t.password) return true;
  const role = normRole(t.role);
  if (role === "securetextfield" || role === "passwordtext" || role === "password") return true;
  if (!TEXT_ROLES.has(role)) return false;
  return allNames(t).some((n) =>
    readings(n).some((f) =>
      /(?<![\p{L}\p{N}])(?:password|passcode|passphrase|passwd|contraseña|contrasena|mot de passe|passwort|kennwort|senha|пароль)(?![\p{L}\p{N}])/u.test(
        f,
      ) || /^(?:(?:enter )?(?:your )?pin(?: code| number)?)$|密码|密碼|パスワード|비밀번호|كلمة المرور|पासवर्ड/u.test(f),
    ),
  );
}

function isTerminal(t: ActTarget): boolean {
  if (normRole(t.role) === "terminal") return true;
  if (t.app && TERMINAL_APPS.test(t.app)) return true;
  // The Windows Run box and its Linux relatives take a command line.
  return (
    /^(?:run|run application|enter a command|run command)$/iu.test((t.title ?? "").trim()) ||
    allNames(t).some((n) => /^open:$/iu.test(n.trim()))
  );
}

/** Places nobody but the person may touch. Checked before anything else. */
function untouchable(t: ActTarget): Classification | null {
  const seen = [t.title, t.dialog, t.name].filter((s): s is string => Boolean(s)).map(normalize);
  if (seen.some((s) => s.includes(CONFIRM_TITLE.toLowerCase()))) {
    return refuse("own_prompt", "This is Clipy asking the person. Only the person can answer it.");
  }
  const app = (t.app ?? "").trim();
  if (OS_PROMPT_APPS.test(app) || [t.title, t.dialog].some((s) => s && OS_PROMPT_TEXT.test(normalize(s)))) {
    return refuse("os_prompt", "This is the computer asking for permission. Only the person can answer it.");
  }
  return null;
}

function turnsOffSecurity(t: ActTarget): boolean {
  const names = allNames(t).map(normalize);
  // A window title counts only in the apps that hold such switches: a web page
  // about firewalls is not one.
  const settings = t.app && (SYSTEM_APPS.test(t.app.trim()) || SECURITY_SOFTWARE.test(t.app)) ? [t.app, t.title] : [];
  const place = [...names, t.dialog, ...settings].filter((s): s is string => Boolean(s)).map(normalize);
  if (!place.some((p) => SECURITY_SOFTWARE.test(p))) return false;
  if (names.some((n) => BACKS_OUT.test(n))) return false;
  if (names.some((n) => TURN_OFF.test(n))) return true;
  // A switch that is itself the protection, or a yes to "turn off the firewall?"
  if (TOGGLE_ROLES.has(normRole(t.role))) return true;
  return Boolean(t.dialog && TURN_OFF.test(normalize(t.dialog)) && SECURITY_SOFTWARE.test(normalize(t.dialog)));
}

function classifyPress(t: ActTarget, button: string): Classification {
  const role = normRole(t.role);
  const names = allNames(t);
  if (turnsOffSecurity(t)) {
    return refuse("security_software", "This would turn off a protection on this computer.");
  }
  // On Linux a middle click pastes the selection.
  if (button === "middle" && (TEXT_ROLES.has(role) || isTerminal(t) || isPassword(t))) {
    const pasted = classifyType("", t);
    if (pasted.risk !== "none") return pasted;
  }
  if (names.length === 0 && (OPAQUE_ROLES.has(role) || !TEXT_ROLES.has(role))) {
    // Rows, cells and text without a name are ordinary content; a control
    // without one could be anything.
    if (!CONTENT_ROLES.has(role)) return confirm("unknown_target");
  }
  if (OPAQUE_ROLES.has(role)) {
    const kind = names.map(wordKind).find(Boolean);
    return kind ? confirm(kind) : confirm("unknown_target");
  }
  // A right click opens a menu; what it holds is asked about when it is clicked.
  if (button === "right") return NONE;
  if (button === "middle" && /tab/u.test(role)) return confirm("close");
  // Putting the cursor in a field changes nothing. What is typed is checked then.
  // "Text" is also what Windows calls a plain label, so a short risky one asks.
  const shown = normalize(names[0] ?? "");
  const words = shown.split(" ").length;
  if (TEXT_ROLES.has(role)) {
    const kind = role === "text" && words <= 2 ? wordKind(names[0]) : null;
    return kind ? confirm(kind) : NONE;
  }

  if (words <= 4 && names.some((n) => PASTES.test(normalize(n)))) {
    return confirm("unknown_target", "Clipy cannot tell where this would paste.");
  }
  if (role === "menuitem" && names.some((n) => COPIES.test(normalize(n)))) {
    return confirm("unknown_target", "Clipy cannot tell what this would copy.");
  }
  const isContent = CONTENT_ROLES.has(role);
  const long = isContent ? words > 3 : role === "link" ? words > 8 : false;
  const backsOut = BACKS_OUT.test(shown);
  if (!long && !COOKIE_BANNER.test(shown)) {
    for (const name of names) {
      const kind = wordKind(name);
      // "Close" or "Cancel" in a dialog backs out of it.
      if (kind && !(backsOut && (kind === "close" || kind === "system") && t.dialog)) return confirm(kind);
    }
  }
  if (t.dialog && !isContent && !backsOut) {
    const kind = wordKind(t.dialog);
    if (kind) return confirm(kind);
  }
  if (t.app && VAULT_APPS.test(t.app)) return confirm("credentials");
  if (t.app && SYSTEM_APPS.test(t.app.trim()) && !isContent && role !== "link" && !/menu/u.test(role) && !backsOut) {
    return confirm("system");
  }
  return NONE;
}

/** What Return would do here. */
function classifyReturn(t: ActTarget): Classification {
  if (isPassword(t)) return confirm("credentials");
  const role = normRole(t.role);
  if (!TEXT_ROLES.has(role)) {
    if (CONTENT_ROLES.has(role) && !t.dialog) return NONE;
    return classifyPress(t, "left");
  }
  const names = allNames(t);
  if (role === "searchfield" || role === "searchbox" || names.some((n) => SEARCH_FIELD.test(normalize(n)))) return NONE;
  if ((t.app && CHAT_APPS.test(t.app)) || names.some((n) => CHAT_FIELD.test(normalize(n)))) return confirm("send");
  if (t.dialog) {
    const kind = wordKind(t.dialog);
    if (kind) return confirm(kind);
  }
  if (MULTILINE_ROLES.has(role)) return NONE;
  return confirm("send", "Return can submit this form.");
}

function classifyKey(keys: string, t: ActTarget | null): Classification {
  const chord = parseKeys(keys);
  if (!chord) return confirm("unknown_target", `Clipy does not know the key "${keys}".`);
  const { mods, key } = chord;
  const spelled = spellings(mods, key);
  const among = (chords: Set<string>) => spelled.some((c) => chords.has(c));
  const role = normRole(t?.role);
  const inText = Boolean(t) && TEXT_ROLES.has(role);
  const printable = [...key].length === 1 || key === "space";

  if (among(CLOSE_CHORDS)) return confirm("close");
  if (among(SYSTEM_CHORDS)) return confirm("system");
  // Shift+Delete also cuts.
  if (t && isPassword(t) && among(CUT_CHORDS)) return refuse("password", PASSWORD_KEYS);
  if (among(DELETE_CHORDS) && !(inText && spelled.some((c) => /^cmd\+(?:backspace|delete)$/u.test(c)))) return confirm("delete");
  if (among(RUN_CHORDS)) return confirm("run");
  if (t && isPassword(t) && !PASSWORD_SAFE.test(key) && !spelled.some((c) => c === "ctrl+a" || c === "cmd+a")) {
    return refuse("password", PASSWORD_KEYS);
  }
  if (t && isTerminal(t)) return TERMINAL_SAFE.has(key) && !mods.includes("ctrl") ? NONE : confirm("run");
  if (among(SEND_CHORDS)) return confirm("send");

  const typing = mods.length === 0 || (mods.length === 1 && mods[0] === "shift");
  // Pasting is typing words Clipy has not seen.
  if (among(PASTE_CHORDS)) return classifyType("", t);
  if (key === "enter" || (key === "space" && typing && !inText)) {
    if (!t) return confirm("unknown_target");
    // Shift+Return is a new line in a composer.
    if (key === "enter" && inText && mods.join() === "shift" && !isPassword(t)) return NONE;
    return key === "enter" ? classifyReturn(t) : classifyPress(t, "left");
  }
  if ((key === "delete" || key === "backspace") && !inText) {
    return t ? confirm("delete") : confirm("unknown_target");
  }
  // Alt plus a letter presses whatever button has that letter underlined.
  if (printable && key !== "space" && mods.length === 1 && mods[0] === "alt") return confirm("unknown_target");
  // Text sent one key at a time is still text.
  if (printable && typing && inText) return classifyType(key === "space" ? " " : key, t);
  // A single letter outside a text field is an app shortcut: # deletes in some mail apps.
  // With Shift a key types something else (Shift+3 is that #), and which one
  // depends on the keyboard.
  if (printable && typing && !(mods.length ? /^[+*%()]$/u : /^[\d.,+\-*/=%()]$/u).test(key)) return confirm("unknown_target");
  return NONE;
}

function classifyType(text: string, t: ActTarget | null): Classification {
  if (!t) return confirm("unknown_target");
  if (isPassword(t)) return refuse("password", "Clipy never types into a password field. The person types it.");
  if (SECURITY_COMMANDS.test(text)) {
    return refuse("security_software", "This command would turn off a protection on this computer.");
  }
  if (isTerminal(t)) return confirm("run");
  if (!TEXT_ROLES.has(normRole(t.role))) return confirm("unknown_target");
  if (looksLikeSecret(text) || allNames(t).some((n) => wordKind(n) === "credentials")) return confirm("credentials");
  if (t.app && VAULT_APPS.test(t.app)) return confirm("credentials");
  if (/^\s*(?:javascript|vbscript|data|file):/iu.test(text) && allNames(t).some((n) => SEARCH_FIELD.test(normalize(n)))) {
    return confirm("run", "This address can run code or open files.");
  }
  // A line break presses Return in the middle of the text.
  if (/[\r\n]/u.test(text)) return classifyReturn(t);
  return NONE;
}

const EXECUTABLE = /\.(?:exe|bat|cmd|com|ps1|vbs|js|jse|wsf|scr|msc|sh|bash|zsh|command|tool|workflow|scpt|applescript|run|bin|jar|py|rb|pl|desktop|appimage|reg|lnk|url|webloc)$/iu;
const INSTALLER = /\.(?:msi|msix|msixbundle|appx|appxbundle|dmg|pkg|mpkg|deb|rpm|flatpak|flatpakref|snap|crx|xpi|vsix|apk|mobileconfig)$/iu;

function classifyAddress(what: string): Classification {
  const s = what.trim();
  const scheme = /^([a-z][a-z0-9+.-]*):/iu.exec(s)?.[1]?.toLowerCase();
  const isDrive = /^[a-z]:[\\/]/iu.test(s);
  if (scheme && !isDrive) {
    if (scheme === "http" || scheme === "https" || s.toLowerCase() === "about:blank") return NONE;
    if (/^(?:chrome|edge|brave|about|chrome-extension|ms-settings|x-apple\.systempreferences)$/u.test(scheme)) {
      return confirm("system");
    }
    return confirm("run", `A ${scheme}: link hands control to another app.`);
  }
  if (INSTALLER.test(s)) return confirm("install");
  if (EXECUTABLE.test(s)) return confirm("run");
  if (/[;|&`$<>\n]/u.test(s) || /^-/u.test(s)) return confirm("run");
  return NONE;
}

export function classify(action: ActAction, target?: ActTarget | null): Classification {
  const t = target && Object.values(target).some((v) => v !== undefined && v !== null && v !== "") ? target : null;
  // Looking is allowed anywhere except inside a password field.
  if (action.type === "look" || action.type === "wait" || action.type === "hover") return NONE;
  if (action.type === "read") {
    return t && isPassword(t) ? refuse("password", "Clipy never reads a password field.") : NONE;
  }
  if (t) {
    const blocked = untouchable(t);
    if (blocked) return blocked;
  }
  switch (action.type) {
    case "scroll":
      return NONE;
    case "click":
      return t ? classifyPress(t, action.button ?? "left") : confirm("unknown_target");
    case "type":
      return classifyType(action.text, t);
    case "key":
      return classifyKey(action.keys, t);
    case "select": {
      if (!t) return confirm("unknown_target");
      const kind = wordKind(action.value);
      return kind ? confirm(kind) : NONE;
    }
    case "drag": {
      // Text dragged out of the field lands where it can be read.
      if (t && isPassword(t)) return refuse("password", "Clipy never takes anything out of a password field.");
      if (!t || !action.to) return confirm("unknown_target");
      const blocked = untouchable(action.to);
      if (blocked) return blocked;
      if (isPassword(action.to)) return refuse("password", "Clipy never types into a password field. The person types it.");
      const kind = allNames(action.to).map(wordKind).find(Boolean) ?? null;
      if (kind) return confirm(kind);
      const from = normRole(t.role);
      if (/slider|scrollbar|splitter|thumb|separator/u.test(from) || TEXT_ROLES.has(from)) return NONE;
      if (OPAQUE_ROLES.has(from) || OPAQUE_ROLES.has(normRole(action.to.role))) return confirm("unknown_target");
      return NONE;
    }
    case "open":
      return classifyAddress(action.what);
    case "navigate":
      return /^(?:https?:|about:blank$)/iu.test(action.url.trim()) || !/^[a-z][a-z0-9+.-]*:/iu.test(action.url.trim())
        ? NONE
        : classifyAddress(action.url);
    case "upload":
      return confirm("send", "This sends a file from this computer.");
    case "download":
      return NONE;
    case "close":
      return confirm("close");
    case "dialog": {
      if (!action.accept) return NONE;
      const kind = wordKind(t?.dialog ?? t?.name);
      return confirm(kind ?? "unknown_target");
    }
    case "script":
      return confirm("run");
    default:
      return refuse("unknown_action", "Clipy does not know this action.");
  }
}
