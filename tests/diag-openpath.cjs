// 诊断3：独立 Electron 里测 shell.openPath('C:\Windows\explorer.exe') 是否有效
const { app, shell } = require('electron');
const os = require('os');
const path = require('path');
app.setPath('userData', path.join(os.tmpdir(), 'md-openpath-diag'));
app.whenReady().then(async () => {
  const err = await shell.openPath('C:\\Windows\\explorer.exe');
  console.log('openPath(explorer.exe) err =', JSON.stringify(err));
  const err2 = await shell.openPath('C:\\Windows');
  console.log('openPath(C:\\Windows folder) err =', JSON.stringify(err2));
  setTimeout(() => app.exit(0), 500);
});
