process.stderr.write(
  'The legacy SQL migration runner is retired. Use `npx prisma migrate deploy` and `npx prisma migrate status` instead.\n',
);
process.exitCode = 1;
