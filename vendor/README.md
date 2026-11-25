# Paquetes DarkCompany

Los archivos tgz son distribuciones versionadas de [DarkCompanyUI](../../DarkCompanyUI/), no copias editables de sus fuentes. Permiten instalar con el lock en CI/EAS sin acceso a otro checkout o al registro privado.

Actualizar desde la biblioteca con `npm run pack:consumer -- ../DarkMoneyApp native`; después ejecutar `npm install` en esta app y validar. [darkcompany-packages.json](darkcompany-packages.json) registra versión y SHA-256. Conservar los paquetes referenciados por el manifest y retirar archivos antiguos solo cuando ya no tengan consumidores.

Los adaptadores locales conservan el host de hojas y reglas financieras; la implementación compartida está en la biblioteca. Esta distribución no modifica módulos nativos ni publica OTA automáticamente.
