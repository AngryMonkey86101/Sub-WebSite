export default {
  // ssh2 умеет работать через встроенный crypto Node. Не переносим нативные
  // ускорители, собранные для другой ABI на компьютере разработчика.
  rebuildConfig: { onlyModules: [] },
  packagerConfig: {
    asar: true,
    executableName: 'nomad-vpn-admin',
    appBundleId: 'org.nomadvpn.admin',
    ignore: /^\/(?:node_modules\/(?:cpu-features|nan|ssh2\/lib\/protocol\/crypto\/build)|src|test|out|\.cache|\.git|index\.html|tsconfig\.json|package-lock\.json|[^/]*\.mjs|[^/]*\.md)(?:\/|$)/
  },
  makers: [
    { name: '@electron-forge/maker-squirrel', config: { name: 'NomadVpnAdmin', exe: 'nomad-vpn-admin.exe' } },
    { name: '@electron-forge/maker-zip', platforms: ['win32', 'linux'] },
    { name: '@electron-forge/maker-deb', config: { options: { bin: 'nomad-vpn-admin' } } },
    { name: '@electron-forge/maker-rpm', config: { options: { bin: 'nomad-vpn-admin' } } }
  ]
};
