/**
 * What Fry says and understands by itself in other languages (Phase 15 §11): yes and no, its end,
 * and its own few sentences. All the rest is the model's, which speaks them anyway. The word lists
 * are whole sentences on purpose: a "yes" somewhere in a sentence is not a yes.
 */
export interface Language {
  name: string;
  /** In its own words, for the user. */
  own: string;
  greet: string;
  yes: string;
  no: string;
  go: string;
  hush: string;
  /** What ends "watch me", and what forgets it. */
  done: string;
  forget: string;
  /** How a question begins. */
  asks: string;
  /** A voice of Piper, for the neural voice. */
  piper: string;
  say: Record<Line, string>;
}

export type Line = "failed" | "done" | "stopped" | "offer" | "kept" | "timer" | "reminder" | "what" | "shall" | "command" | "send" | "delete" | "pay" | "install" | "security" | "step" | "plan" | "watch" | "watched" | "nothing" | "keep" | "notKept" | "changes" | "unsure";

export const ENGLISH: Record<Line, string> = {
  failed: "That did not work.",
  done: "Done.",
  stopped: "Stopped.",
  offer: "Shall I remember how to do that?",
  kept: "Kept.",
  timer: "Your timer is done.",
  reminder: "Reminder:",
  what: "what?",
  shall: "Shall I?",
  command: "This runs a command.",
  send: "This sends or publishes something.",
  delete: "This deletes something.",
  pay: "This spends money.",
  install: "This installs or removes a program.",
  security: "This is about security.",
  step: "This needs your yes.",
  plan: "I have a plan. It is on the screen. Shall I go ahead?",
  watch: "Show me. Say hey Fry, done, when you are finished.",
  watched: "I saw {n} steps.",
  nothing: "I saw nothing that I could do again.",
  keep: "Shall I keep it?",
  notKept: "Not kept.",
  changes: "Is {text} different each time?",
  unsure: "Some of it I could not make out. The routine's file says what I have.",
};

export const LANGUAGES: Record<string, Language> = {
  es: {
    name: "Spanish", own: "Español", greet: "oye|hola|ey",
    yes: "sí|si|claro|vale|de acuerdo|adelante|hazlo|sí por favor|por supuesto|está bien|dale", no: "no|no gracias|mejor no|cancela|no lo hagas|para",
    go: "adiós|adios|chao|hasta luego|buenas noches|eso es todo|nada más|ya está|vete|gracias|muchas gracias|cancela|olvídalo", hush: "para|basta|silencio|cállate|callate|calla|detente",
    done: "listo|ya está|ya esta|terminé|he terminado|he acabado|hecho", forget: "cancela|olvídalo|olvidalo|déjalo",
    asks: "qué|que|quién|cuándo|cuando|dónde|donde|cuál|por qué|cómo|como|cuánto|cuántos|cuántas|es|está|hay|puedes decirme|dime|explica|explícame|lee|léeme|resume|traduce|cuéntame",
    piper: "es_ES-davefx-medium",
    say: { failed: "No ha funcionado.", done: "Hecho.", stopped: "Parado.", offer: "¿Quieres que recuerde cómo se hace?", kept: "Guardado.", timer: "Se acabó el tiempo.", reminder: "Recordatorio:", what: "¿qué?", shall: "¿Lo hago?", command: "Esto ejecuta un comando.", send: "Esto envía o publica algo.", delete: "Esto borra algo.", pay: "Esto gasta dinero.", install: "Esto instala o quita un programa.", security: "Esto afecta a la seguridad.", step: "Para esto necesito tu permiso.", plan: "Tengo un plan. Está en la pantalla. ¿Sigo adelante?", watch: "Enséñame. Cuando termines, di: hey Fry, listo.", watched: "He visto {n} pasos.", nothing: "No he visto nada que pueda repetir.", keep: "¿Lo guardo?", notKept: "No lo he guardado.", changes: "¿{text} cambia cada vez?", unsure: "Hay partes que no he entendido. En el archivo está lo que tengo." },
  },
  fr: {
    name: "French", own: "Français", greet: "salut|dis|eh|hé",
    yes: "oui|ouais|d'accord|vas y|vas-y|bien sûr|oui s'il te plaît|ok|fais le|fais-le|allez y", no: "non|non merci|annule|ne fais pas ça|surtout pas|arrête",
    go: "au revoir|salut|à plus|à plus tard|bonne nuit|c'est tout|c'est bon|rien|rien d'autre|merci|merci beaucoup|annule|laisse tomber|va t'en", hush: "arrête|stop|tais toi|tais-toi|silence|ça suffit|chut",
    done: "c'est fait|terminé|fini|j'ai fini|c'est bon|voilà", forget: "annule|laisse tomber|oublie",
    asks: "qu'est|que|quoi|qui|quand|où|quel|quelle|quels|quelles|pourquoi|comment|combien|est-ce|est ce|y a|dis moi|dis-moi|explique|lis|résume|traduis|raconte",
    piper: "fr_FR-siwis-medium",
    say: { failed: "Ça n'a pas marché.", done: "C'est fait.", stopped: "Arrêté.", offer: "Je retiens comment faire ça ?", kept: "C'est noté.", timer: "Le temps est écoulé.", reminder: "Rappel :", what: "quoi ?", shall: "Je le fais ?", command: "Cela lance une commande.", send: "Cela envoie ou publie quelque chose.", delete: "Cela supprime quelque chose.", pay: "Cela dépense de l'argent.", install: "Cela installe ou retire un programme.", security: "Cela touche à la sécurité.", step: "Pour cela, j'ai besoin de ton accord.", plan: "J'ai un plan. Il est à l'écran. Je continue ?", watch: "Montre-moi. Quand tu as fini, dis : hey Fry, terminé.", watched: "J'ai vu {n} étapes.", nothing: "Je n'ai rien vu que je puisse refaire.", keep: "Je le garde ?", notKept: "Je ne l'ai pas gardé.", changes: "Est-ce que {text} change à chaque fois ?", unsure: "Il y a des parties que je n'ai pas comprises. Le fichier dit ce que j'ai." },
  },
  de: {
    name: "German", own: "Deutsch", greet: "hallo|he|na",
    yes: "ja|jawohl|klar|okay|ok|in ordnung|mach das|mach es|tu es|ja bitte|gerne|gern|los", no: "nein|nee|nein danke|lieber nicht|abbrechen|nicht machen|lass das|stopp",
    go: "tschüss|tschüs|auf wiedersehen|bis später|gute nacht|das ist alles|das war's|das wars|nichts|nichts weiter|danke|vielen dank|danke schön|abbrechen|vergiss es|geh weg", hush: "stopp|halt|ruhe|sei still|sei ruhig|hör auf|genug|leise",
    done: "fertig|ich bin fertig|erledigt|das war's|das wars|das war es", forget: "abbrechen|vergiss es|vergiss das",
    asks: "was|wer|wen|wem|wann|wo|wohin|welche|welcher|welches|warum|wieso|wie|wie viel|wie viele|ist|sind|gibt es|hat|kannst du mir sagen|sag mir|erkläre|erklär|lies|fasse|übersetze|erzähl",
    piper: "de_DE-thorsten-medium",
    say: { failed: "Das hat nicht geklappt.", done: "Erledigt.", stopped: "Angehalten.", offer: "Soll ich mir merken, wie das geht?", kept: "Gemerkt.", timer: "Die Zeit ist um.", reminder: "Erinnerung:", what: "was?", shall: "Soll ich?", command: "Dafür wird ein Befehl ausgeführt.", send: "Damit wird etwas gesendet oder veröffentlicht.", delete: "Damit wird etwas gelöscht.", pay: "Das kostet Geld.", install: "Damit wird ein Programm installiert oder entfernt.", security: "Das betrifft die Sicherheit.", step: "Dafür brauche ich dein Ja.", plan: "Ich habe einen Plan. Er steht auf dem Bildschirm. Soll ich anfangen?", watch: "Zeig es mir. Sag am Ende: hey Fry, fertig.", watched: "Ich habe {n} Schritte gesehen.", nothing: "Ich habe nichts gesehen, das ich wiederholen kann.", keep: "Soll ich es behalten?", notKept: "Nicht behalten.", changes: "Ist {text} jedes Mal anders?", unsure: "Einiges habe ich nicht verstanden. In der Datei steht, was ich habe." },
  },
  it: {
    name: "Italian", own: "Italiano", greet: "ciao|ehi|senti",
    yes: "sì|si|certo|va bene|d'accordo|fallo|vai|sì grazie|ok|procedi", no: "no|no grazie|meglio di no|annulla|non farlo|ferma",
    go: "ciao|arrivederci|a dopo|buonanotte|buona notte|è tutto|basta così|niente|nient'altro|grazie|grazie mille|annulla|lascia perdere|vai via", hush: "basta|fermati|ferma|silenzio|zitto|stai zitto|smettila",
    done: "fatto|finito|ho finito|ecco fatto|è fatto", forget: "annulla|lascia perdere|dimentica",
    asks: "cosa|che|chi|quando|dove|quale|quali|perché|come|quanto|quanti|quante|è|c'è|ci sono|dimmi|spiega|spiegami|leggi|leggimi|riassumi|traduci|raccontami",
    piper: "it_IT-paola-medium",
    say: { failed: "Non ha funzionato.", done: "Fatto.", stopped: "Fermato.", offer: "Vuoi che ricordi come si fa?", kept: "Salvato.", timer: "Il tempo è scaduto.", reminder: "Promemoria:", what: "cosa?", shall: "Lo faccio?", command: "Questo esegue un comando.", send: "Questo invia o pubblica qualcosa.", delete: "Questo elimina qualcosa.", pay: "Questo spende denaro.", install: "Questo installa o rimuove un programma.", security: "Questo riguarda la sicurezza.", step: "Per questo mi serve il tuo sì.", plan: "Ho un piano. È sullo schermo. Procedo?", watch: "Fammi vedere. Quando hai finito, di': hey Fry, fatto.", watched: "Ho visto {n} passaggi.", nothing: "Non ho visto nulla che posso ripetere.", keep: "Lo tengo?", notKept: "Non l'ho tenuto.", changes: "{text} cambia ogni volta?", unsure: "Alcune parti non le ho capite. Nel file c'è quello che ho." },
  },
  pt: {
    name: "Portuguese", own: "Português", greet: "olá|ola|oi|ei",
    yes: "sim|claro|está bem|tá bom|tudo bem|pode|pode fazer|faz isso|faça isso|sim por favor|ok|vai", no: "não|nao|não obrigado|não obrigada|melhor não|cancela|não faças|não faça|para",
    go: "tchau|adeus|até logo|até mais|boa noite|é só isso|é tudo|nada|nada mais|obrigado|obrigada|muito obrigado|cancela|esquece|deixa pra lá", hush: "para|pare|chega|silêncio|cala a boca|quieto|basta",
    done: "pronto|terminei|acabei|feito|já está", forget: "cancela|esquece|deixa pra lá",
    asks: "o que|que|quem|quando|onde|qual|quais|por que|porque|como|quanto|quantos|quantas|é|há|tem|me diz|me diga|diz me|explica|explique|lê|leia|resume|resuma|traduz|traduza|conta",
    piper: "pt_BR-faber-medium",
    say: { failed: "Não funcionou.", done: "Pronto.", stopped: "Parado.", offer: "Quer que eu lembre como se faz isso?", kept: "Guardado.", timer: "O tempo acabou.", reminder: "Lembrete:", what: "o quê?", shall: "Posso fazer?", command: "Isto executa um comando.", send: "Isto envia ou publica algo.", delete: "Isto apaga algo.", pay: "Isto gasta dinheiro.", install: "Isto instala ou remove um programa.", security: "Isto mexe com a segurança.", step: "Para isto preciso do seu sim.", plan: "Tenho um plano. Está na tela. Posso começar?", watch: "Me mostre. Quando terminar, diga: hey Fry, pronto.", watched: "Vi {n} passos.", nothing: "Não vi nada que eu possa repetir.", keep: "Posso guardar?", notKept: "Não guardei.", changes: "{text} muda a cada vez?", unsure: "Há partes que não entendi. No arquivo está o que tenho." },
  },
  hi: {
    name: "Hindi", own: "हिन्दी", greet: "हे|अरे|नमस्ते|सुनो|हाय|ओके",
    yes: "हाँ|हां|जी हाँ|जी हां|जी|ठीक है|कर दो|कर दीजिए|ज़रूर|जरूर|बिल्कुल|करो|haan|theek hai|kar do", no: "नहीं|ना|नही|मत करो|रहने दो|नहीं धन्यवाद|रुको|nahi|mat karo",
    go: "अलविदा|बाय|शुभ रात्रि|बस इतना ही|बस|कुछ नहीं|धन्यवाद|शुक्रिया|रहने दो|जाओ|alvida|shukriya", hush: "रुको|रुक जाओ|चुप|चुप रहो|बस करो|शांत|ruko|chup",
    done: "हो गया|हो गई|पूरा हो गया|बस हो गया|ho gaya", forget: "रहने दो|भूल जाओ|छोड़ो|rehne do",
    asks: "क्या|कौन|कब|कहाँ|कहां|कौनसा|कौन सा|क्यों|कैसे|कितना|कितने|कितनी|बताओ|मुझे बताओ|बताइए|समझाओ|पढ़ो|पढ़कर|अनुवाद|kya|kaun|kab|kahan|kyon|kaise|kitna|batao",
    piper: "hi_IN-priyamvada-medium",
    say: { failed: "यह नहीं हो पाया।", done: "हो गया।", stopped: "रोक दिया।", offer: "क्या मैं याद रखूँ कि यह कैसे करते हैं?", kept: "याद रख लिया।", timer: "समय पूरा हो गया।", reminder: "याद दिला दूँ:", what: "क्या?", shall: "क्या मैं कर दूँ?", command: "इसके लिए एक कमांड चलेगी।", send: "इससे कुछ भेजा या प्रकाशित होगा।", delete: "इससे कुछ मिट जाएगा।", pay: "इसमें पैसे खर्च होंगे।", install: "इससे कोई प्रोग्राम इंस्टॉल होगा या हटेगा।", security: "यह सुरक्षा से जुड़ा है।", step: "इसके लिए आपकी हाँ चाहिए।", plan: "मेरे पास एक योजना है। वह स्क्रीन पर है। क्या मैं शुरू करूँ?", watch: "मुझे करके दिखाइए। पूरा होने पर कहिए: हे फ्राई, हो गया।", watched: "मैंने {n} कदम देखे।", nothing: "मैंने ऐसा कुछ नहीं देखा जो मैं दोहरा सकूँ।", keep: "क्या मैं इसे रख लूँ?", notKept: "नहीं रखा।", changes: "क्या {text} हर बार बदलता है?", unsure: "कुछ हिस्से मैं समझ नहीं पाया। जो समझा वह फ़ाइल में है।" },
  },
};

let current: Language | undefined;

/** The language the user speaks with Fry, for this process. English words are understood in each. */
export function speakLanguage(code: string | undefined): void {
  current = code ? LANGUAGES[code.toLowerCase().slice(0, 2)] : undefined;
}

/** The one in use; undefined for English. */
export const language = (): Language | undefined => current;

/** One of Fry's own sentences. */
export function line(which: Line, values: Record<string, string | number> = {}): string {
  return (current?.say ?? ENGLISH)[which].replace(/\{(\w+)\}/g, (all, k: string) => (k in values ? String(values[k]) : all));
}

/** Whether these words, without marks, are one of a list: "sí, claro" is both of two. */
export function isOneOf(list: keyof Pick<Language, "yes" | "no" | "go" | "hush" | "done" | "forget">, words: string): boolean {
  if (!current || !words) return false;
  const all = current[list].split("|").map((w) => w.replace(/-/g, " ").replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`^(?:${all.join("|")})(?: (?:${all.join("|")}|por favor|bitte|s'il te plaît|per favore|please|fry))*$`, "u").test(words);
}

/** Whether a sentence begins as a question does in this language. */
export function beginsAsQuestion(words: string): boolean {
  return current !== undefined && new RegExp(`^(?:${current.asks})(?= |$)`, "u").test(words);
}
