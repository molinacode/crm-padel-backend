/** Textos vigentes. Una versión nueva se inserta; la anterior deja de estar vigente. */
const ENCARGADOS =
  'Para prestar el servicio acceden a los datos, como encargados del tratamiento y sin usarlos para fines propios, el alojamiento (Hetzner, en la Unión Europea) y el correo (Zoho Mail, en la Unión Europea). Las visitas a la aplicación se miden con Umami en un servidor propio (analytics.molinacode.es), sin cookies y sin identificador publicitario. Esa medición no incluye el nombre, el teléfono ni el contenido de la solicitud, y no comienza hasta que se acepta esta cláusula.';

const DERECHOS =
  'Usted tiene derecho a obtener información sobre si en V3 Sports estamos tratando sus datos personales, por lo que puede ejercer sus derechos de acceso, rectificación, supresión y portabilidad de datos y oposición y limitación a su tratamiento ante V3 Sports, Doctor Moreno 32, 3ºB, o en la dirección electrónica info@v3sports.es, identificándose suficientemente en su solicitud por medios electrónicos o, en su defecto, mediante solicitud debidamente firmada. No obstante, si el responsable del tratamiento tuviese dudas razonables en relación con la identidad de la persona física que cursa la solicitud podrá solicitar que se facilite información adicional necesaria para confirmar su identidad. Asimismo, y especialmente si considera que no ha obtenido satisfacción plena en el ejercicio de sus derechos, podrá presentar una reclamación ante la autoridad nacional de control dirigiéndose a estos efectos a la Agencia Española de Protección de Datos, C/ Jorge Juan, 6 – 28001 Madrid.';

const RESPONSABLE = `Datos del responsable del tratamiento:
Identidad: V3 Sports — NIF: 71184270R
Dirección postal: Doctor Moreno 32, 3ºB
Teléfono: +34637671817 — Correo electrónico: info@v3sports.es`;

const CLAUSULAS = [
  {
    clave: 'clientes',
    version: 1,
    titulo: 'Cláusula de clientes',
    cuerpo: `${RESPONSABLE}

En V3 Sports tratamos la información que nos facilita con el fin de prestarles el servicio solicitado y realizar su facturación. Los datos proporcionados se conservarán mientras se mantenga la relación comercial o durante el tiempo necesario para cumplir con las obligaciones legales y atender las posibles responsabilidades que pudieran derivar del cumplimiento de la finalidad para la que los datos fueron recabados. Los datos no se cederán a terceros salvo en los casos en que exista una obligación legal. ${ENCARGADOS} ${DERECHOS}

Asimismo, solicitamos su autorización para ofrecerle productos y servicios relacionados con los contratados y fidelizarle como cliente.`,
  },
  {
    clave: 'potenciales',
    version: 1,
    titulo: 'Cláusula de potenciales clientes',
    cuerpo: `${RESPONSABLE}

En V3 Sports tratamos la información que nos facilita con el fin de prestarles el servicio solicitado o enviarle la información requerida. Los datos proporcionados se conservarán mientras no nos solicite el cese de la actividad. Los datos no se cederán a terceros salvo en los casos en que exista una obligación legal. ${ENCARGADOS} ${DERECHOS}

Asimismo, solicitamos su autorización para enviarle publicidad relacionada con nuestros productos y servicios por cualquier medio (postal, email o teléfono) e invitarle a eventos organizados por la empresa.`,
  },
  {
    clave: 'baja',
    version: 1,
    titulo: 'Baja y eliminación de datos',
    cuerpo: `${RESPONSABLE}

Al firmar, V3 Sports eliminará los datos personales de la ficha y de la cuenta. Si no firma, la baja no se ejecuta y los datos se conservan. Se guarda esta firma, con el día y la hora, como prueba. El cobro que una ley obligue a conservar no se destruye con esta firma.`,
  },
];

module.exports = { CLAUSULAS };
