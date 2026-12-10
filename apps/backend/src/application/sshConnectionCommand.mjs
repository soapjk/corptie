import { RemoteWorkspaceError } from "../runtime/sshWorkspaceTransport.mjs";

function invalid(message) {
  throw new RemoteWorkspaceError("SSH_COMMAND_INVALID", message);
}

// Parse a connection specification, never a shell program.
export function parseConnectionCommand(command) {
  if (typeof command !== "string" || command.length > 4096 || /[\x00-\x1f]/u.test(command)) invalid("Enter one SSH command.");
  const words = [];
  let word = "", quote = "", escaped = false, started = false;
  for (const character of command) {
    if (escaped) { word += character; escaped = false; }
    else if (character === "\\" && quote !== "'") { escaped = true; started = true; }
    else if (quote) { if (character === quote) quote = ""; else word += character; }
    else if (character === "'" || character === '"') { quote = character; started = true; }
    else if (character === " ") { if (started) words.push(word); word = ""; started = false; }
    else { word += character; started = true; }
  }
  if (quote || escaped) invalid("Unclosed quote or escape in SSH command.");
  if (started) words.push(word);
  if (!["ssh", "/usr/bin/ssh"].includes(words.shift())) invalid("Start the command with ssh.");
  const options = [];
  let destination;
  while (words.length) {
    const token = words.shift();
    if (!token.startsWith("-")) {
      if (destination || words.length) invalid("Place the SSH destination last. Remote commands are unsupported.");
      destination = token;
      break;
    }
    if (token === "-C") { options.push(token); continue; }
    const flag = token.slice(0, 2);
    if (!["-i", "-p", "-l", "-o"].includes(flag)) invalid("Unsupported SSH connection option: " + flag);
    const value = token.slice(2) || words.shift();
    if (!value || value.startsWith("-")) invalid("Missing SSH option value.");
    if (flag === "-p" && (!/^\d+$/u.test(value) || +value < 1 || +value > 65535)) invalid("Invalid SSH port.");
    if (flag === "-l" && !/^[\w.-]+$/u.test(value)) invalid("Invalid SSH user.");
    if (flag === "-o" && !/^(?:IdentitiesOnly=(?:yes|no)|AddressFamily=(?:any|inet|inet6)|PreferredAuthentications=publickey)$/iu.test(value)) invalid("Unsupported SSH configuration option.");
    options.push(flag, value);
  }
  const match = /^(?:([\w.-]+)@)?([A-Za-z0-9][A-Za-z0-9._-]{0,252})$/u.exec(destination ?? "");
  if (!match) invalid("Enter user@host or a hostname.");
  if (match[1]) options.push("-l", match[1]);
  return { hostAlias: match[2], options };
}
