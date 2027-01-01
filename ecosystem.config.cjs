module.exports = {
  apps: [
    {
      // Keep exactly one process: the ingest queue is in-memory, and pending
      // recovery relies on each mailbox's tmp/ directory.
      name: 'treehole-mailbox',
      script: 'src/server.js',
      cwd: __dirname,
      node_args: '--env-file=.env',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      max_restarts: 10,
      min_uptime: '10s',
      watch: false,
      time: true,
      env: {
        NODE_ENV: 'production',
      },
    },
  ],
};
