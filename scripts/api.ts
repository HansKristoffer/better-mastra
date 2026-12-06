// Writes api.txt: every export of every subpath, one per line. `--check`
// fails when api.txt is stale, so a change to the public API shows in review
// and the PR that removes or renames a name also adds it to UPGRADING.md.
import ts from 'typescript'

const pkg = await Bun.file('package.json').json()
const subpaths = Object.keys(pkg.exports) as string[]
const entry = (subpath: string) =>
	subpath === '.' ? 'src/index.ts' : `src/${subpath.slice(2)}/index.ts`

const { compilerOptions } = ts.readConfigFile('tsconfig.json', ts.sys.readFile)
	.config as { compilerOptions: object }
const program = ts.createProgram(
	subpaths.map(entry),
	ts.convertCompilerOptionsFromJson(compilerOptions, '.').options
)
const checker = program.getTypeChecker()

const lines = subpaths.flatMap((subpath) => {
	const source = program.getSourceFile(entry(subpath))
	const module = source && checker.getSymbolAtLocation(source)
	if (!module) throw new Error(`No module for ${subpath}`)
	const name = subpath === '.' ? pkg.name : `${pkg.name}${subpath.slice(1)}`
	return checker
		.getExportsOfModule(module)
		.map((symbol) => `${name} ${symbol.name}`)
		.sort()
})
const text = `${lines.join('\n')}\n`

if (process.argv.includes('--check')) {
	if ((await Bun.file('api.txt').text()) !== text) {
		console.error(
			'api.txt is stale: run `bun scripts/api.ts`, and list each removed or renamed export in UPGRADING.md.'
		)
		process.exit(1)
	}
} else {
	await Bun.write('api.txt', text)
}
