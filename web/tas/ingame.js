// ingame.js - the guide to playing a CS 1.6 run in the game with Bunnymod XT, with the run's own file, map and console command in it.
//
//   InGame.open({map, file, time, server})   show it: file: the .hltas's name, time: the run's (text) or null while it doesn't
//                                            finish, server: SimHost.serverParts' answer
//   InGame.command(file)                     what to type in the game's console
//   InGame.html(o)                           the guide itself
(function (root) {
  'use strict';
  const BXT = 'https://github.com/YaLTeR/BunnymodXT/releases/latest', INJECTOR = 'https://github.com/YaLTeR/BunnymodXT-Injector/releases/latest';
  const ZIP = 'https://www.7-zip.org/';
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const command = (file) => `bxt_tas_loadscript ${/[^A-Za-z0-9_.-]/.test(file) ? `"${file}"` : file}`;
  const away = (url, text) => `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${text}</a>`;

  function html(o) {
    const map = encodeURIComponent(o.map);
    return `<div class="mhead">Play your run in Counter-Strike 1.6 <button data-close title="Close (Esc)">×</button></div>
      <p class="hint">You need three things: Counter-Strike 1.6 from Steam on Windows, the map, and Bunnymod XT. That is a free tool which presses your run's keys in the real game, on your own computer.</p>
      <p class="warn"><b>Never join a server while Bunnymod XT is loaded: you can get a VAC ban.</b> Close the game when you are done, and start it again to play online.</p>
      <h2>Once</h2>
      <ol>
        <li>Make a new folder anywhere, for example <kbd>C:\\bxt</kbd>.</li>
        <li>Download <b>1-BunnymodXT-Windows.7z</b> from ${away(BXT, "Bunnymod XT's own page")} (under Assets) and unpack it. Put <b>BunnymodXT.dll</b> into that folder. If Windows can't open the .7z, use the free ${away(ZIP, '7-Zip')}.</li>
        <li>Download <b>Injector.exe</b> from ${away(INJECTOR, "the injector's page")} into the same folder. It loads Bunnymod XT into the game, which some virus scanners don't like: its makers call that a false alarm.</li>
        <li>In Steam, right-click Counter-Strike, Properties, and type <kbd>-console</kbd> under Launch options.</li>
        <li>Get the map. If you have played <b>${esc(o.map)}</b> on Surf Gateway, you have it already. If not, ${away(`https://speedrun.eu/maps/${map}/download`, 'download it')} and unzip it into the game's <kbd>cstrike</kbd> folder, so that <kbd>${esc(o.map)}.bsp</kbd> ends up in <kbd>cstrike\\maps</kbd>.</li>
      </ol>
      <h2>Each time</h2>
      <ol>
        <li>Put <b>${esc(o.file)}</b> into the <b>Half-Life</b> folder, next to <kbd>hl.exe</kbd> (not into cstrike). To find it: in Steam, right-click Counter-Strike, Manage, Browse local files.</li>
        <li>Start Counter-Strike and wait for the main menu. Then start <b>Injector.exe</b> from your folder.</li>
        <li>In the game, open the console with the key under Esc, paste this and press Enter:
          <div class="cmd"><code>${esc(command(o.file))}</code><button data-copy>copy</button></div></li>
        <li>Hands off the mouse and keyboard. The map loads and your run starts by itself${o.time ? `. Here it takes <b>${esc(o.time)}</b>` : ''}. Let it play to the end before you close the game. To see it again, enter the same line again.</li>
      </ol>
      ${o.time ? '' : '<p class="hint">This run doesn\'t finish the map yet. The game plays it up to where it ends.</p>'}
      ${o.server && o.server.length ? `<p class="warn">This map has ${esc(o.server.join(' and '))}, which only work on Surf Gateway's server. If your run uses them, it goes another way from there in your own game.</p>` : ''}
      <h2>If it doesn't work</h2>
      <dl>
        <dt>"Unknown command: bxt_tas_loadscript"</dt><dd>Bunnymod XT isn't loaded. Start Injector.exe again while the game is open, as administrator if it shows an error. Some virus scanners remove it: check that both files are still there. If it still isn't known, choose <kbd>steam_legacy</kbd> in Steam under Properties, Betas, for Half-Life and for Counter-Strike: that is the version this was tried with.</dd>
        <dt>"Error loading the script file"</dt><dd>The file is in another folder or has another name. Browsers add <kbd>(1)</kbd> to a second download: rename it, or put the name in quotes.</dd>
        <dt>Your movement is wrong afterwards</dt><dd>The game was closed in the middle of a run and saved Bunnymod XT's movement speeds. Type <kbd>cl_forwardspeed 400; cl_backspeed 400; cl_sidespeed 400</kbd> in the console: 400 is the game's own value.</dd>
        <dt>The map doesn't load</dt><dd>The map or one of its files is missing. Join Surf Gateway's server on this map once, without Bunnymod XT, and the game downloads them all.</dd>
      </dl>`;
  }

  let box = null;
  function open(o) {
    if (!box) {
      box = document.createElement('dialog');
      box.id = 'te_ingame'; box.className = 'mbox'; box.tabIndex = -1;
      box.addEventListener('click', async (e) => {
        if (e.target === box || e.target.closest('[data-close]')) { box.close(); return; }
        const b = e.target.closest('[data-copy]'); if (!b) return;
        const code = b.previousElementSibling;
        try { await navigator.clipboard.writeText(code.textContent); b.textContent = 'copied'; }
        catch (err) { getSelection().selectAllChildren(code); b.textContent = 'press Ctrl+C'; }
      });
      document.body.appendChild(box);
    }
    box.innerHTML = `<div class="in">${html(o)}</div>`;                      // (a click beside it is on the dialog itself)
    if (!box.open) box.showModal();
    box.scrollTop = 0; box.focus();
  }

  const api = { open, command, html };
  if (typeof module === 'object' && module.exports) module.exports = api; else root.InGame = api;
})(typeof self !== 'undefined' ? self : this);
