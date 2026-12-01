// A seam, not a gate (#1043): installs started by a dashboard route run a stand-in, so no test can register a
// scheduled task or install a program on the real Windows of the machine the suite runs on.
process.env['MARVEEN_INSTALL_POWERSHELL'] = '/bin/false'
