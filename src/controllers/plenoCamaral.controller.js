// src/controllers/plenoCamaral.controller.js
//
// Módulo "Pleno Camaral": administra los senadores (titulares y suplentes)
// desde el CMS, incluyendo la subida de sus fotos.
//
// ⚠️ Las fotos se sirven desde /senadores/... (express.static de /public/senadores),
//    NO desde /uploads. Es la ruta que ya usan comisiones, directiva y el
//    hemiciclo, así que mantenerla evita romper nada.

const path = require('path');
const fs = require('fs');
const Senador = require('../models/Senador');
const DirectivaCamaral = require('../models/DirectivaCamaral');
const DocumentoLegislativo = require('../models/DocumentoLegislativo');
// Escapado de regex: evita ReDoS y SyntaxError con entradas como "(a+)+" o "["
const { regexSeguroLimitado } = require('../utils/regexSeguro');

// ============================================
// CONFIGURACIÓN DE ALMACENAMIENTO
// ============================================
const PUBLIC_DIR = path.join(__dirname, '..', '..', 'public');
const SENADORES_DIR = path.join(PUBLIC_DIR, 'senadores');

// Prefijo público con el que Express sirve public/senadores
const PREFIJO_PUBLICO = '/senadores';

/**
 * Devuelve la carpeta de destino dentro de public/senadores según el tipo
 * y el grupo del senador. Se mantiene la estructura existente:
 *   public/senadores/titulares/g1|g2|g3/
 *   public/senadores/suplentes/g1|g2|g3/
 * Si no se conoce el grupo, se usa "otros".
 */
const carpetaDestino = (tipo, fotoActual) => {
  const base = tipo === 'suplente' ? 'suplentes' : 'titulares';

  // Intentar deducir el grupo (g1/g2/g3) de la ruta actual
  let grupo = 'otros';
  if (typeof fotoActual === 'string') {
    const m = fotoActual.match(/\/(g[123])\//i);
    if (m) grupo = m[1].toLowerCase();
  }

  return path.join(SENADORES_DIR, base, grupo);
};

/** Convierte un nombre en un nombre de archivo seguro (sin tildes ni espacios). */
const slugArchivo = (nombre) =>
  String(nombre || 'senador')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, ' ')
    .toUpperCase()
    .substring(0, 60) || 'SENADOR';

// ============================================
// 📡 LISTADOS
// ============================================

/**
 * GET /api/pleno-camaral
 * Devuelve titulares y suplentes, con sus fotos resueltas.
 *
 * Query:
 *   ?tipo=titular|suplente
 *   ?q=texto
 *   ?sinFoto=true   → solo los que no tienen foto
 *   ?estado=activo
 */
const getSenadores = async (req, res) => {
  try {
    const { tipo, q, sinFoto, estado } = req.query;

    const filtros = {};
    if (tipo === 'titular' || tipo === 'suplente') filtros.tipo = tipo;
    if (estado) filtros.estado = estado;

    if (q && typeof q === 'string' && q.trim()) {
      // ⚠️ Se escapa el texto: sin esto, ?q=(a+)+$ cuelga Node (ReDoS)
      //    y ?q=[ lanza SyntaxError.
      const rx = regexSeguroLimitado(q, 100);
      if (rx) {
        filtros.$or = [
          { name: rx },
          { party: rx },
          { partyShort: rx },
          { department: rx },
          { suplente: rx }
        ];
      }
    }

    let senadores = await Senador.find(filtros)
      .sort({ tipo: 1, seatNumber: 1 })
      .lean();

    // Filtro de "sin foto" (se hace en memoria porque la ruta puede ser '')
    if (sinFoto === 'true') {
      senadores = senadores.filter((s) => {
        if (s.tipo === 'suplente') return !s.foto;
        // Un titular "sin foto" también cuenta si falta la del suplente
        return !s.foto || !s.fotoSuplente;
      });
    }

    res.json({
      success: true,
      data: senadores,
      total: senadores.length
    });
  } catch (error) {
    console.error('❌ [plenoCamaral.getSenadores]', error);
    res.status(500).json({
      success: false,
      message: 'Error al obtener los senadores'
    });
  }
};

/**
 * GET /api/pleno-camaral/:id
 */
const getSenadorById = async (req, res) => {
  try {
    const { id } = req.params;

    // El ID puede ser el numérico (id) o el _id de Mongo
    let senador = null;
    if (/^\d+$/.test(id)) {
      senador = await Senador.findOne({ id: Number(id) }).lean();
    } else {
      senador = await Senador.findById(id).lean();
    }

    if (!senador) {
      return res.status(404).json({
        success: false,
        message: 'Senador no encontrado'
      });
    }

    res.json({ success: true, data: senador });
  } catch (error) {
    console.error('❌ [plenoCamaral.getSenadorById]', error);
    res.status(500).json({
      success: false,
      message: 'Error al obtener el senador'
    });
  }
};

// ============================================
// 🔐 ACTUALIZACIÓN DE DATOS
// ============================================

/**
 * Campos que se pueden editar desde el CMS.
 * El `id`, `slug` y `seatNumber` NO se tocan (romperían las referencias
 * de comisiones, directiva y el hemiciclo).
 */
const CAMPOS_EDITABLES = [
  'name',
  'party',
  'partyShort',
  'partyColor',
  'department',
  'cargo',
  // 'M' | 'F' | null → define "Senador por" / "Senadora por" en el portal
  'sexo',
  'comision',
  'comite',
  'estado',
  // Información personal
  'fechaNacimiento',
  'nacidoEn',
  'ocupacion',
  'distritos',
  // Redes
  'facebook',
  'twitter',
  'instagram',
  'youtube',
  'tiktok',
  // 📜 Proyectos de ley destacados (objeto { cantidad, lista })
  'proyectosLey'
];

/**
 * Campos del SUPLENTE embebido en el registro del titular.
 * Se editan con el mismo PUT, pero en el body con el sufijo `Suplente`.
 * El nombre del suplente va en `suplente` y su slug en `slugSuplente`.
 */
const CAMPOS_EDITABLES_SUPLENTE = [
  'suplente',
  'slugSuplente',
  'comiteSuplente',
  'cargoSuplente',
  // 'M' | 'F' | null → "Senador Suplente" / "Senadora Suplente"
  'sexoSuplente',
  // Información personal
  'fechaNacimientoSuplente',
  'nacidoEnSuplente',
  'ocupacionSuplente',
  // Redes
  'facebookSuplente',
  'twitterSuplente',
  'instagramSuplente',
  'youtubeSuplente',
  'tiktokSuplente'
];

/**
 * PUT /api/pleno-camaral/:id
 * Body: cualquiera de CAMPOS_EDITABLES (titular) o
 *       CAMPOS_EDITABLES_SUPLENTE (suplente embebido).
 */
const updateSenador = async (req, res) => {
  try {
    const { id } = req.params;
    const cambios = {};

    const parsear = (valor) =>
      valor === null ? '' : String(valor).trim();

    // --- Campos del titular ---
    for (const campo of CAMPOS_EDITABLES) {
      if (req.body[campo] !== undefined) {
        if (campo === 'distritos') {
          cambios[campo] = Array.isArray(req.body[campo])
            ? req.body[campo].map((d) => String(d).trim()).filter(Boolean)
            : [];
        } else if (campo === 'proyectosLey') {
          // Objeto { cantidad, lista }: se normaliza y se ignoran tipos raros
          const pl = req.body[campo] || {};
          const cantidad = Number(pl.cantidad);
          cambios[campo] = {
            cantidad: Number.isFinite(cantidad) && cantidad >= 0 ? Math.trunc(cantidad) : 0,
            lista: Array.isArray(pl.lista)
              ? pl.lista.map((t) => String(t).trim()).filter(Boolean)
              : []
          };
        } else {
          cambios[campo] = parsear(req.body[campo]);
        }
      }
    }

    // --- Campos del suplente embebido ---
    for (const campo of CAMPOS_EDITABLES_SUPLENTE) {
      if (req.body[campo] !== undefined) {
        cambios[campo] = parsear(req.body[campo]);
      }
    }

    // El nombre es obligatorio
    if (cambios.name !== undefined && !cambios.name) {
      return res.status(400).json({
        success: false,
        message: 'El nombre del senador no puede quedar vacío'
      });
    }

    if (Object.keys(cambios).length === 0) {
      return res.status(400).json({
        success: false,
        message: 'No se recibió ningún campo para actualizar'
      });
    }

    const senador = await Senador.findOne({ id: Number(id) });
    if (!senador) {
      return res.status(404).json({
        success: false,
        message: 'Senador no encontrado'
      });
    }

    // Si se renombra al suplente y no se envía slug, se regenera
    if (
      cambios.suplente !== undefined &&
      !cambios.slugSuplente &&
      cambios.suplente
    ) {
      cambios.slugSuplente = cambios.suplente
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9\s-]/g, '')
        .trim()
        .replace(/\s+/g, '-');
    }

    Object.assign(senador, cambios);
    await senador.save();

    const titulares = Object.keys(cambios).filter((c) => CAMPOS_EDITABLES.includes(c));
    const suplentes = Object.keys(cambios).filter((c) =>
      CAMPOS_EDITABLES_SUPLENTE.includes(c)
    );

    console.log(
      `✅ [plenoCamaral] Actualizado ${senador.name} | titular: ${titulares.length} campo(s)` +
        (suplentes.length ? ` | suplente: ${suplentes.length} campo(s)` : '')
    );

    res.json({
      success: true,
      message: 'Senador actualizado exitosamente',
      data: senador.toObject()
    });
  } catch (error) {
    console.error('❌ [plenoCamaral.updateSenador]', error);
    res.status(500).json({
      success: false,
      message: `Error al actualizar el senador: ${error.message}`
    });
  }
};

// ============================================
// 📤 FOTO
// ============================================

/**
 * POST /api/pleno-camaral/:id/foto
 * multipart: campo `foto`
 * Query/body opcional: `destino=titular|suplente`
 *
 * Para un titular, `destino=suplente` reemplaza fotoSuplente.
 * Para un suplente, siempre escribe `foto`.
 */
const uploadFoto = async (req, res) => {
  const archivoTemporal = req.file ? req.file.path : null;

  try {
    if (!req.file) {
      return res.status(400).json({
        success: false,
        message: 'No se subió ninguna imagen'
      });
    }

    const { id } = req.params;
    const destino = req.body.destino === 'suplente' ? 'suplente' : 'titular';

    const senador = await Senador.findOne({ id: Number(id) });
    if (!senador) {
      if (archivoTemporal) fs.unlinkSync(archivoTemporal);
      return res.status(404).json({
        success: false,
        message: 'Senador no encontrado'
      });
    }

    // Dónde se guardará: public/senadores/titulares/g1/...
    const fotoActual =
      destino === 'suplente' ? senador.fotoSuplente : senador.foto;
    const carpeta = carpetaDestino(
      destino === 'suplente' ? 'suplente' : senador.tipo,
      fotoActual
    );

    fs.mkdirSync(carpeta, { recursive: true });

    // Nombre definitivo: NOMBRE SENADOR + sufijo único + extensión.
    //
    // ⚠️ El sufijo (timestamp) es imprescindible: si se guardara siempre con el
    // mismo nombre, la URL no cambiaría y el navegador seguiría mostrando la
    // foto antigua desde la caché, tanto en el CMS como en el sitio público.
    // ============================================
    // Optimizar la imagen antes de guardarla
    //
    // Las fotos de cámara llegan a 20 MB y con 4000px de ancho, pero en el
    // sitio se muestran como máximo a ~10vw. Guardarlas tal cual desperdicia
    // disco y hace que la página cargue lenta para los visitantes.
    //
    // Se redimensiona a 800x800 máximo y se comprime a WebP (mejor relación
    // calidad/peso que PNG o JPG). Si sharp falla, se guarda el original
    // para no bloquear la subida.
    // ============================================
    const TAMANO_MAXIMO = 800;
    const ANCHO_MAXIMO = (process.env.FOTO_MAX_PX && Number(process.env.FOTO_MAX_PX)) || TAMANO_MAXIMO;

    let archivoAGuardar = archivoTemporal;
    let extensionFinal = (path.extname(req.file.originalname) || '.png').toLowerCase();
    let optimizada = false;

    try {
      const sharp = require('sharp');

      const rutaOptimizada = path.join(
        path.dirname(archivoTemporal),
        `opt-${Date.now()}-${Math.round(Math.random() * 1e9)}.webp`
      );

      await sharp(archivoTemporal)
        .rotate() // respeta la orientación EXIF de las fotos de móvil
        .resize({
          width: ANCHO_MAXIMO,
          height: ANCHO_MAXIMO,
          fit: 'inside',
          withoutEnlargement: true
        })
        .webp({ quality: 88 })
        .toFile(rutaOptimizada);

      const pesoOriginal = fs.statSync(archivoTemporal).size;
      const pesoOptimizado = fs.statSync(rutaOptimizada).size;

      archivoAGuardar = rutaOptimizada;
      extensionFinal = '.webp';
      optimizada = true;

      console.log(
        `🖼️  [uploadFoto] Optimizada: ${(pesoOriginal / 1024 / 1024).toFixed(2)} MB → ` +
        `${(pesoOptimizado / 1024).toFixed(0)} KB`
      );
    } catch (e) {
      console.warn('⚠️  [uploadFoto] No se pudo optimizar, se guarda el original:', e.message);
    }

    const nombreBase = destino === 'suplente'
      ? slugArchivo(senador.suplente || `${senador.name} SUPLENTE`)
      : slugArchivo(senador.name);
    const ext = extensionFinal;
    const sufijo = Date.now();
    const nombreArchivo = `${nombreBase}-${sufijo}${ext}`;
    const destinoAbsoluto = path.join(carpeta, nombreArchivo);

    fs.renameSync(archivoAGuardar, destinoAbsoluto);

    // Si se optimizó, el temporal original ya no hace falta
    if (optimizada && archivoTemporal !== archivoAGuardar && fs.existsSync(archivoTemporal)) {
      try { fs.unlinkSync(archivoTemporal); } catch { /* ignorar */ }
    }

    // Ruta pública: /senadores/titulares/g1/NOMBRE-1723456789012.png
    const rutaRelativa = `/${path
      .relative(PUBLIC_DIR, destinoAbsoluto)
      .split(path.sep)
      .join('/')}`;

    // Guardar la ruta anterior para borrar el archivo viejo
    const rutaAnterior = destino === 'suplente' ? senador.fotoSuplente : senador.foto;

    if (destino === 'suplente') {
      senador.fotoSuplente = rutaRelativa;
    } else {
      senador.foto = rutaRelativa;
    }

    await senador.save();

    // Borrar el archivo anterior de forma segura: solo si está dentro de
    // public/senadores y ya no lo referencia nadie.
    if (rutaAnterior && rutaAnterior !== rutaRelativa) {
      try {
        const anteriorAbsoluta = path.join(
          PUBLIC_DIR,
          rutaAnterior.replace(/^\/+/, '')
        );
        const dentroDeSenadores = anteriorAbsoluta
          .replace(/\\/g, '/')
          .includes('/public/senadores/');

        if (dentroDeSenadores && fs.existsSync(anteriorAbsoluta)) {
          const enUso = await Senador.countDocuments({
            $or: [{ foto: rutaAnterior }, { fotoSuplente: rutaAnterior }]
          });
          if (enUso === 0) {
            fs.unlinkSync(anteriorAbsoluta);
            console.log(`🗑️  Archivo anterior eliminado: ${rutaAnterior}`);
          }
        }
      } catch (e) {
        // Nunca debe impedir que la subida se confirme
        console.warn('⚠️  No se pudo borrar la foto anterior:', e.message);
      }
    }

    console.log(
      `🖼️  [plenoCamaral] Foto actualizada (${destino}): ${rutaRelativa}`
    );

    res.json({
      success: true,
      message: 'Foto actualizada exitosamente',
      data: {
        senadorId: senador.id,
        nombre: senador.name,
        destino,
        foto: destino === 'suplente' ? senador.fotoSuplente : senador.foto,
        url: rutaRelativa
      }
    });
  } catch (error) {
    console.error('❌ [plenoCamaral.uploadFoto]', error);
    if (archivoTemporal && fs.existsSync(archivoTemporal)) {
      try { fs.unlinkSync(archivoTemporal); } catch { /* ignore */ }
    }
    res.status(500).json({
      success: false,
      message: `Error al subir la foto: ${error.message}`
    });
  }
};

/**
 * DELETE /api/pleno-camaral/:id/foto?destino=titular|suplente
 * Vacía el campo (no borra el archivo del disco, para evitar pérdidas).
 */
const eliminarFoto = async (req, res) => {
  try {
    const { id } = req.params;
    const destino = req.query.destino === 'suplente' ? 'suplente' : 'titular';

    const senador = await Senador.findOne({ id: Number(id) });
    if (!senador) {
      return res.status(404).json({
        success: false,
        message: 'Senador no encontrado'
      });
    }

    if (destino === 'suplente') {
      senador.fotoSuplente = '';
    } else {
      senador.foto = '';
    }

    await senador.save();

    res.json({
      success: true,
      message: 'Foto quitada del registro (el archivo sigue en disco)',
      data: senador.toObject()
    });
  } catch (error) {
    console.error('❌ [plenoCamaral.eliminarFoto]', error);
    res.status(500).json({
      success: false,
      message: 'Error al quitar la foto'
    });
  }
};

// ============================================
// 📊 RESUMEN
// ============================================

/**
 * GET /api/pleno-camaral/resumen
 * Contadores para el panel.
 */
const getResumen = async (req, res) => {
  try {
    // ⚠️ Los suplentes NO son registros con tipo 'suplente':
    //    están embebidos en el titular (campo `suplente` + `fotoSuplente`).
    const titulares = await Senador.countDocuments({ tipo: { $ne: 'suplente' } });

    const suplentes = await Senador.countDocuments({
      tipo: { $ne: 'suplente' },
      suplente: { $nin: ['', null] }
    });

    const sinFotoTitular = await Senador.countDocuments({
      tipo: { $ne: 'suplente' },
      $or: [{ foto: '' }, { foto: null }, { foto: { $exists: false } }]
    });

    const sinFotoSuplente = await Senador.countDocuments({
      tipo: { $ne: 'suplente' },
      suplente: { $nin: ['', null] },
      $or: [{ fotoSuplente: '' }, { fotoSuplente: null }, { fotoSuplente: { $exists: false } }]
    });

    res.json({
      success: true,
      data: {
        titulares,
        suplentes,
        total: titulares + suplentes,
        sinFotoTitular,
        sinFotoSuplente
      }
    });
  } catch (error) {
    console.error('❌ [plenoCamaral.getResumen]', error);
    res.status(500).json({
      success: false,
      message: 'Error al obtener el resumen'
    });
  }
};

// ============================================
// 📢 PÚBLICO — Formato compatible con el frontend
// ============================================

/**
 * Convierte los registros de MongoDB al formato que ya usaba el frontend
 * en `data/senadores.js`:
 *
 *   - Titulares: id 1..36 (el id numérico del senador)
 *   - Suplentes: id 37..71 (los del titular + 36), tipo 'suplente',
 *                con titularId apuntando al id del titular.
 *
 * Así el hemiciclo y las brigadas funcionan sin reescribir su lógica.
 */
const getPlenoPublico = async (req, res) => {
  try {
    const titularesDB = await Senador.find({ tipo: { $ne: 'suplente' } })
      .sort({ seatNumber: 1 })
      .lean();

    const titulares = [];
    const suplentes = [];

    // Offset para los ids de suplente (36 titulares → el primero es 37)
    const OFFSET = 36;

    for (const s of titularesDB) {
      titulares.push({
        id: s.id,
        tipo: 'titular',
        seatNumber: s.seatNumber,
        name: s.name,
        slug: s.slug,
        sexo: s.sexo || null,
        party: s.party,
        partyShort: s.partyShort,
        partyColor: s.partyColor,
        department: s.department,
        comision: s.comision || null,
        comite: s.comite || null,
        cargo: s.cargo || null,
        foto: s.foto || '',
        fechaNacimiento: s.fechaNacimiento || null,
        nacidoEn: s.nacidoEn || null,
        ocupacion: s.ocupacion || null,
        distritos: s.distritos || [],
        facebook: s.facebook || null,
        twitter: s.twitter || null,
        instagram: s.instagram || null,
        youtube: s.youtube || null,
        tiktok: s.tiktok || null,
        estado: s.estado || 'activo',

        // 📜 Proyectos de ley destacados (se muestran en /senador/:slug)
        proyectosLey: {
          cantidad: s.proyectosLey?.cantidad || 0,
          lista: Array.isArray(s.proyectosLey?.lista) ? s.proyectosLey.lista : []
        },

        // Datos del suplente embebido
        suplente: s.suplente || null,
        slugSuplente: s.slugSuplente || null,
        fotoSuplente: s.fotoSuplente || null,
        comiteSuplente: s.comiteSuplente || null,
        cargoSuplente: s.cargoSuplente || null
      });

      // Suplente como registro independiente (solo si existe)
      const nombreSuplente = (s.suplente || '').trim();
      if (nombreSuplente) {
        suplentes.push({
          id: s.id + OFFSET,
          tipo: 'suplente',
          seatNumber: s.seatNumber,
          name: nombreSuplente,
          sexo: s.sexoSuplente || null,
          slug:
            s.slugSuplente ||
            nombreSuplente
              .normalize('NFD')
              .replace(/[\u0300-\u036f]/g, '')
              .toLowerCase()
              .replace(/[^a-z0-9\s-]/g, '')
              .trim()
              .replace(/\s+/g, '-'),
          party: s.party,
          partyShort: s.partyShort,
          partyColor: s.partyColor,
          department: s.department,
          comision: null,
          comite: s.comiteSuplente || null,
          cargo: s.cargoSuplente || null,
          // La foto del suplente se sirve desde su propia ruta
          foto: s.fotoSuplente || '',
          fechaNacimiento: s.fechaNacimientoSuplente || null,
          nacidoEn: s.nacidoEnSuplente || null,
          ocupacion: s.ocupacionSuplente || null,
          facebook: s.facebookSuplente || null,
          twitter: s.twitterSuplente || null,
          instagram: s.instagramSuplente || null,
          youtube: s.youtubeSuplente || null,
          tiktok: s.tiktokSuplente || null,
          estado: 'activo',

          // 📜 Proyectos de ley del suplente (si los tiene)
          proyectosLey: {
            cantidad: s.proyectosLeySuplente?.cantidad || 0,
            lista: Array.isArray(s.proyectosLeySuplente?.lista)
              ? s.proyectosLeySuplente.lista
              : []
          },

          // Vínculo con su titular
          titularId: s.id,
          titular: s.name,
          suplenteDe: s.name
        });
      }
    }

    const data = [...titulares, ...suplentes];

    // La directiva, tal como la consume el hemiciclo
    const directivaDB = await DirectivaCamaral.findOne({ activa: true }).lean();
    let directivaIds = [6, 12, 13, 24, 32, 33]; // fallback histórico
    if (directivaDB) {
      const ids = [
        directivaDB.presidenteId,
        directivaDB.primeraViceId,
        directivaDB.segundaViceId,
        directivaDB.primeraSecretariaId,
        directivaDB.segundaSecretariaId,
        directivaDB.terceraSecretariaId
      ].filter((x) => x != null);
      if (ids.length > 0) directivaIds = ids;
    }

    res.json({
      success: true,
      data,
      directiva: directivaIds,
      total: {
        titulares: titulares.length,
        suplentes: suplentes.length,
        todos: data.length
      }
    });
  } catch (error) {
    console.error('❌ [plenoCamaral.getPlenoPublico]', error);
    res.status(500).json({
      success: false,
      message: 'Error al obtener el pleno camaral'
    });
  }
};

// ============================================
// CONTEOS DE TRABAJO LEGISLATIVO POR SENADOR
// GET /api/pleno-camaral/conteos/:slug
//
// Devuelve, para el senador indicado, cuántos documentos de cada tipo
// existen en los que aparece como peticionario/proyectista.
//
// Sirve para el bloque de estadísticas de su perfil:
//   Legislación    → Proyectos Aprobados y En Tratamiento
//   Fiscalización  → Peticiones de Informe Escrito y Oral
//   Gestión        → Minutas de Comunicación y Homenajes Camarales
//
// La coincidencia es tolerante a tildes y mayúsculas, porque en la base
// los nombres están en MAYÚSCULAS ("ANA MARÍA CRISPÍN CHOQUE") y en el
// perfil en Capitalizado ("Ana María Crispín Choque").
// ============================================

const EQUIVALENTES_TILDE_CONTEOS = {
  a: 'aáàäâã', e: 'eéèëê', i: 'iíìïî', o: 'oóòöôõ',
  u: 'uúùüû', n: 'nñ', c: 'cç'
};

/** Escapa los caracteres especiales de una expresión regular. */
const escaparRegexConteos = (texto) =>
  String(texto).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Construye un patrón que acepta el texto escrito con o sin tildes. */
const regexToleranteATildesConteos = (texto) => {
  let patron = '';

  for (const caracter of String(texto).normalize('NFC')) {
    const base = caracter
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase();

    const grupo = EQUIVALENTES_TILDE_CONTEOS[base];
    patron += grupo ? `[${grupo}]` : escaparRegexConteos(caracter);
  }

  return patron;
};

/** Tipos de documento que se cuentan, agrupados por categoría. */
const TIPOS_CONTEO = {
  legislacion: {
    aprobados: 'proyecto-ley-aprobados',
    tratamiento: 'proyecto-ley-tratamiento-senado'
  },
  fiscalizacion: {
    informeEscrito: 'peticion-informe-escrito',
    informeOral: 'peticion-informe-oral'
  },
  gestion: {
    minutas: 'minuta-comunicacion',
    homenajes: 'homenaje-camaral'
  }
};

const getConteosPorSenador = async (req, res) => {
  try {
    const { slug } = req.params;

    // ============================================
    // 1. Localizar al senador
    //
    // Hay que buscar en DOS sitios, porque el modelo guarda a los
    // suplentes EMBEBIDOS en el documento del titular:
    //
    //   { name: "Kathia Quiroga...",  slug: "kathia-...",           ← titular
    //     suplente: "Leonardo Roca Eguez",                          ← suplente
    //     slugSuplente: "leonardo-roca-eguez" }
    //
    // Por eso no basta con findOne({ slug }): un suplente nunca se
    // encontraría.
    // ============================================
    let senador = await Senador.findOne({ slug })
      .select('name slug tipo')
      .lean();

    // ¿Es el slug de un suplente embebido?
    if (!senador) {
      const titular = await Senador.findOne({ slugSuplente: slug })
        .select('suplente slugSuplente')
        .lean();

      if (titular) {
        senador = {
          name: titular.suplente,
          slug: titular.slugSuplente,
          tipo: 'suplente'
        };
      }
    }

    if (!senador) {
      return res.status(404).json({
        success: false,
        message: 'Senador no encontrado'
      });
    }

    // ============================================
    // 2. Construir el patrón de búsqueda
    //
    // Buscar por el nombre completo es frágil: basta una letra distinta
    // para no encontrar nada. Caso real:
    //
    //   Senador   : "Kathia Lizbeth Quiroga Fernández"   (Lizbeth)
    //   Documento : "KATHIA LISBETH QUIROGA FERNÁNDEZ"   (Lisbeth)
    //
    // Por eso se busca con VARIAS estrategias y se cuentan los documentos
    // que coincidan con CUALQUIERA de ellas ($or):
    //
    //   1. Nombre completo exacto
    //   2. Nombre de pila + primer apellido   ("kathia.*quiroga")
    //   3. Primer apellido + segundo apellido ("quiroga.*fernandez")
    //
    // Las tres son tolerantes a tildes y mayúsculas.
    // ============================================
    const nombre = String(senador.name || '').trim();

    if (!nombre) {
      return res.json({
        success: true,
        slug,
        nombre: '',
        legislacion: {},
        fiscalizacion: {},
        gestion: {},
        total: 0
      });
    }

    const palabras = nombre
      .normalize('NFC')
      .split(/\s+/)
      .filter(Boolean);

    const variantes = [];

    // 1. Nombre completo
    variantes.push(regexToleranteATildesConteos(nombre));

    if (palabras.length >= 2) {
      // Se asume que las dos últimas palabras son los apellidos
      const primerNombre = palabras[0];
      const apellido1 = palabras[palabras.length - 2];
      const apellido2 = palabras[palabras.length - 1];

      // 2. Nombre de pila + primer apellido   ("kathia.*quiroga")
      variantes.push(
        regexToleranteATildesConteos(primerNombre) + '.*' + regexToleranteATildesConteos(apellido1)
      );

      // 3. Los dos apellidos juntos           ("quiroga.*fernandez")
      //    Solo si son distintos: en nombres con un único apellido
      //    repetido generaría un patrón redundante.
      if (apellido1 !== apellido2) {
        variantes.push(
          regexToleranteATildesConteos(apellido1) + '.*' + regexToleranteATildesConteos(apellido2)
        );
      }
    }

    // Sin duplicados
    const patrones = [...new Set(variantes)];

    const filtroBase = {
      eliminado: false,
      activo: true,
      $or: patrones.map((p) => ({
        peticionario: { $regex: p, $options: 'i' }
      }))
    };

    // 3. Contar en paralelo todos los tipos
    const tareas = [];

    for (const [categoria, tipos] of Object.entries(TIPOS_CONTEO)) {
      for (const [clave, tipo] of Object.entries(tipos)) {
        tareas.push(
          DocumentoLegislativo
            .countDocuments({ ...filtroBase, tipo })
            .then((n) => ({ categoria, clave, n }))
        );
      }
    }

    const resultados = await Promise.all(tareas);

    // 4. Armar la respuesta agrupada
    const respuesta = {
      success: true,
      slug: senador.slug,
      nombre,
      tipo: senador.tipo,
      legislacion: {},
      fiscalizacion: {},
      gestion: {}
    };

    let total = 0;

    for (const r of resultados) {
      respuesta[r.categoria][r.clave] = r.n;
      total += r.n;
    }

    respuesta.total = total;

    res.json(respuesta);
  } catch (error) {
    console.error('❌ [plenoCamaral.getConteosPorSenador]', error);
    res.status(500).json({
      success: false,
      message: 'Error al obtener los conteos del senador'
    });
  }
};

module.exports = {
  getSenadores,
  getSenadorById,
  updateSenador,
  uploadFoto,
  eliminarFoto,
  getResumen,
  getPlenoPublico,
  getConteosPorSenador
};
