// Startup banner: an Ouroboros, the snake that eats its own tail, drawn in ASCII.

const ART = String.raw`
        __,--~~~~--.__
     ,-~  .-~~~~~~-.  ~-.
   ,'   ,'          '.   '.
  /    /              \    \
 |    |   ouroboros    |  <(o\
 |    |                |   \/|
  \    \              /    /
   '.   '.          .'   ,'
     '-._ '~-.__.-~' _.-'
         '~~-~~~-~~'`;

/** Print the banner to stdout, but only on a terminal. Honors NO_COLOR. */
export function printBanner(): void {
	if (!process.stdout.isTTY) return;
	const text = ART.slice(1);
	const out = process.env.NO_COLOR ? text : `\x1b[32m${text.replace("ouroboros", "\x1b[1;33mouroboros\x1b[0;32m")}\x1b[0m`;
	console.log(`${out}\n`);
}
