import { connect, sleep } from "./cap.mjs";
const app = await connect(); const v = process.argv[2] ?? "Deny";
console.log(await app.js(`(()=>{const a=document.querySelector("[aria-label='Approval needed']");if(!a)return 'none';const t=a.innerText;const b=[...a.querySelectorAll('button')].find(b=>b.innerText.trim().startsWith(${JSON.stringify(v)}));b.click();return ${JSON.stringify(v)}+': '+t})()`));
app.close();
