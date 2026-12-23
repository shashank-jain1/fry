/** Fill a command's template with what the user typed after its name. See docs/commands.md. */
export function expandCommand(command, typed) {
  const all = typed.trim();
  const words = splitWords(all);
  let text = command.body;
  const takesArguments = /\$ARGUMENTS|\$[1-9]/.test(text);

  text = text.replaceAll("$ARGUMENTS", all);
  for (let n = 1; n <= 9; n++) text = text.replaceAll(`$${n}`, words[n - 1] ?? "");
  if (!takesArguments && all) text += `\n\nArguments: ${all}`;

  // Commands are never run here: the model is asked to, so that they go through the permission check.
  return text.replace(/!`([^`\n]+)`/g, "(Run `$1` with bash to get this information.)");
}

/** Split what was typed into words like a shell does for simple quoting: 'a b', "a b", and \x outside single quotes. */
export function splitWords(text) {
  const words = [];
  let word = "";
  let inWord = false;
  let quote;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = undefined;
      else if (c === "\\" && quote === '"' && (text[i + 1] === '"' || text[i + 1] === "\\")) word += text[++i];
      else word += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      inWord = true;
    } else if (c === "\\" && i + 1 < text.length) {
      word += text[++i];
      inWord = true;
    } else if (/\s/.test(c)) {
      if (inWord) words.push(word);
      word = "";
      inWord = false;
    } else {
      word += c;
      inWord = true;
    }
  }
  if (inWord) words.push(word);
  return words;
}
