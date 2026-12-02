// CSS Modules: Vite maps each local class name to its generated, scoped name.
declare module "*.module.css" {
	const classes: Record<string, string>;
	export default classes;
}

// Plain stylesheets are imported for their side effect only.
declare module "*.css";
