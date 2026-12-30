// The Node build reads the map settings from the environment like the native one (src/mapcfg.h, surf_ext.c getenv).
Module.preRun = Module.preRun || [];
Module.preRun.push(function () {
  for (var k in process.env) if (/^(SURF_|HLSIM_)/.test(k)) ENV[k] = process.env[k];
});
