const assert = require('node:assert/strict');
const fs = require('node:fs');
const {setTimeout: delay} = require('node:timers/promises');
module.exports = async function smoke(main, getModal, version) {
  const wait = async (target, expr) => {
    for(let i=0; i<100; i++){
      const window=target();
      if(window && await window.webContents.executeJavaScript(expr)) return;
      await delay(50);
    }
    throw Error('Нет ожидаемого элемента '+expr);
  };
  const exec = expr => main.webContents.executeJavaScript(expr);
  await wait(()=>main, `document.querySelector('[data-version]')?.textContent.includes('${version}')`);
  assert(await exec("typeof window.require === 'undefined' && !window.nomad.connect"));
  assert(await exec("document.body.innerText.includes('Обзор серверов')"));
  await delay(350);
  const image = await main.webContents.capturePage().catch(()=>null);
  fs.mkdirSync('out',{recursive:true});
  if(image && !image.isEmpty())fs.writeFileSync('out/overview.png',image.toPNG());
  for(const name of ['Расписание','Переезды','Заказы VPS','Бэкапы','О приложении','Обзор']){
    await exec(`[...document.querySelectorAll('nav button')].find(x=>x.textContent==='${name}').click()`);
    await wait(()=>main, `document.querySelector('nav [aria-current]')?.textContent==='${name}' && !!document.querySelector('h1')`);
  }
  await exec("document.querySelector('header .primary').click()");
  await wait(getModal, "!!document.querySelector('form button[type=submit]:enabled')");
  assert(await getModal().webContents.executeJavaScript("!window.nomad.read && !document.querySelector('[type=password]')"));
  getModal().close();
  await wait(()=>main, "!!document.querySelector('header .primary:enabled')");
};
