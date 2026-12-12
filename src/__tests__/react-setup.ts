// React picks its development or production build when first loaded. Specs that stub NODE_ENV=production still run
// email templates that Vitest compiled to development JSX, so React and its server renderer load here first, as "test".
import "react/jsx-dev-runtime";
import "react-dom/server";
