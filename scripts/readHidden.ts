/** Reads a line from the terminal without echoing the typed characters. */
export function readHidden(prompt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    if (!stdin.isTTY) {
      reject(new Error("비밀번호는 터미널(TTY)에서 직접 입력해야 합니다"));
      return;
    }
    process.stdout.write(prompt);
    let buf = "";
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off("data", onData);
          process.stdout.write("\n");
          resolve(buf);
          return;
        }
        if (ch === "\u0003") {
          stdin.setRawMode(false);
          process.stdout.write("\n");
          process.exit(130);
        }
        if (ch === "\u007f" || ch === "\b") buf = buf.slice(0, -1);
        else buf += ch;
      }
    };
    stdin.on("data", onData);
  });
}

/**
 * Reads a new password twice. Rejects anything outside printable ASCII: with the Korean
 * IME on (한/영), typed letters become 한글 jamo that look like nothing on screen, and the
 * password then never matches what is typed later in English mode.
 */
export async function readNewPassword(min: number, max: number): Promise<string> {
  const password = await readHidden("비밀번호 (영문 입력 상태에서): ");
  if (!/^[\x20-\x7e]+$/.test(password)) {
    throw new Error("영문·숫자·기호 이외의 글자(한글 등)가 들어갔습니다. 한/영 키를 영문으로 바꾸고 다시 실행하세요");
  }
  if (password.length < min || password.length > max) {
    throw new Error(`비밀번호는 ${min}~${max}자여야 합니다 (입력: ${password.length}자)`);
  }
  const confirm = await readHidden("비밀번호 확인: ");
  if (password !== confirm) throw new Error("비밀번호가 일치하지 않습니다");
  console.log(`${password.length}자 비밀번호를 받았습니다`);
  return password;
}
