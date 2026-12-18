import { replay, responses, runCli } from './experiment.mjs';

runCli(() => {
  const [arm, order, file] = process.argv.slice(2);
  console.log(replay(arm, order, responses(file)).next ?? 'DONE');
});
