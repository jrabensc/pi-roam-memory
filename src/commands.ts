const commands = /^\/(remember|recall|forget|correct|memory)(?:\s+([\s\S]*))?$/i;
export const commandOf = (s: string) => s.trim().match(commands);
