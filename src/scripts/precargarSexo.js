// src/scripts/precargarSexo.js
//
// Pre-rellena el campo `sexo` de los senadores para que el portal pueda
// escribir "Senador por X" / "Senadora por X".
//
// POR QUÉ HACE FALTA
//   No hay campo de sexo en la base y NO se puede deducir del cargo:
//   13 senadoras tienen cargos en masculino ("Senador Suplente",
//   "PRESIDENTE DE COMISIÓN").
//
// CÓMO FUNCIONA
//   Usa el primer nombre como pista:
//     - Termina en "a" → F (femenino)
//     - Resto          → M (masculino)
//
//   Los casos dudosos se marcan en el informe para revisarlos a mano
//   desde el CMS, porque la heurística no es infalible.
//
// USO
//   node src/scripts/precargarSexo.js            → simulación
//   node src/scripts/precargarSexo.js --aplicar  → escribe en MongoDB

const mongoose = require('mongoose');
const dotenv = require('dotenv');

dotenv.config();

const { getMongoUri } = require('../config/mongoUri');
const Senador = require('../models/Senador');

const APLICAR = process.argv.includes('--aplicar');

// ============================================
// NOMBRES QUE ROMPEN LA REGLA DE LA "A" FINAL
// ============================================

/** Nombres masculinos que terminan en "a". */
const MASCULINOS_EN_A = new Set([
  'jose', 'josé', 'luca', 'andrea', 'nicola', 'nicolás', 'matia', 'elia',
  'isaia', 'tobia', 'jeremias', 'bautista', 'bauti', 'lucas', 'jonas',
  'adonias', 'lias', 'elias', 'anastasio'
]);

/** Nombres femeninos que NO terminan en "a". */
const FEMENINOS_SIN_A = new Set([
  'carmen', 'isabel', 'raquel', 'esther', 'ester', 'ruth', 'nohemi',
  'noemí', 'miriam', 'mirian', 'judith', 'edith', 'violet', 'rocio',
  'rocío', 'pilar', 'mercedes', 'ines', 'inés', 'soledad', 'consuelo',
  'amparo', 'rosario', 'guadalupe', 'lourdes', 'mabel', 'abril',
  'margaret', 'elizabeth', 'yolanda', 'beatriz', 'luz', 'marisol',
  'maribel', 'nelly', 'kelly', 'wara', 'wanda', 'katia', 'kathia',
  // Detectados al revisar los nombres reales del Senado:
  'betty', 'lenny', 'leonor', 'yasmin', 'yasmín', 'ilse', 'carol',
  'iris', 'abigail', 'mildred', 'consuelo', 'carmen', 'marlene',
  'tania', 'sonia', 'vivian', 'vivien', 'nakary', 'itamar'
]);

/**
 * Infiere el sexo a partir del nombre completo.
 * @returns {{ sexo: 'M'|'F'|null, seguro: boolean, motivo: string }}
 */
const inferirSexo = (nombreCompleto) => {
  const limpio = String(nombreCompleto || '').trim();

  if (!limpio) {
    return { sexo: null, seguro: false, motivo: 'sin nombre' };
  }

  const primerNombre = limpio
    .split(/\s+/)[0]
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

  if (FEMENINOS_SIN_A.has(primerNombre)) {
    return { sexo: 'F', seguro: true, motivo: 'nombre femenino conocido' };
  }

  if (MASCULINOS_EN_A.has(primerNombre)) {
    return { sexo: 'M', seguro: true, motivo: 'nombre masculino conocido' };
  }

  if (primerNombre.endsWith('a')) {
    return { sexo: 'F', seguro: true, motivo: 'termina en a' };
  }

  return { sexo: 'M', seguro: true, motivo: 'resto (asumido masculino)' };
};

// ============================================
// MAIN
// ============================================
const run = async () => {
  console.log('\n' + '═'.repeat(70));
  console.log('👤 PRECARGA DEL CAMPO SEXO');
  console.log('═'.repeat(70));
  console.log(`   Modo: ${APLICAR ? 'APLICAR (escribe en la base)' : 'SIMULACIÓN (no escribe)'}`);
  console.log('═'.repeat(70) + '\n');

  await mongoose.connect(getMongoUri());
  console.log(`🔌 MongoDB: ${mongoose.connection.name}\n`);

  const senadores = await Senador.find({}).select('name slug suplente slugSuplente sexo sexoSuplente').lean();

  console.log(`📋 Senadores en la base: ${senadores.length}\n`);

  let titularesActualizados = 0;
  let suplentesActualizados = 0;
  let yaTienianTitular = 0;
  let yaTienianSuplente = 0;
  const dudosos = [];

  for (const s of senadores) {
    // ---------- Titular ----------
    if (s.sexo) {
      yaTienianTitular++;
    } else if (s.name) {
      const r = inferirSexo(s.name);

      console.log(`   ${r.sexo === 'F' ? '♀' : '♂'} [T] ${String(s.name).padEnd(40)} ${r.sexo}  (${r.motivo})`);

      if (APLICAR) {
        await Senador.updateOne({ _id: s._id }, { $set: { sexo: r.sexo } });
      }
      titularesActualizados++;

      // Casos que conviene revisar a mano
      if (/^(andrea|jose|josé|luca|guadalupe|maria|maría)/i.test(s.name)) {
        dudosos.push({ tipo: 'titular', nombre: s.name, sexo: r.sexo });
      }
    }

    // ---------- Suplente ----------
    if (s.suplente) {
      if (s.sexoSuplente) {
        yaTienianSuplente++;
      } else {
        const r = inferirSexo(s.suplente);

        console.log(`   ${r.sexo === 'F' ? '♀' : '♂'} [S] ${String(s.suplente).padEnd(40)} ${r.sexo}  (${r.motivo})`);

        if (APLICAR) {
          await Senador.updateOne({ _id: s._id }, { $set: { sexoSuplente: r.sexo } });
        }
        suplentesActualizados++;

        if (/^(andrea|jose|josé|luca|guadalupe|maria|maría)/i.test(s.suplente)) {
          dudosos.push({ tipo: 'suplente', nombre: s.suplente, sexo: r.sexo });
        }
      }
    }
  }

  console.log('\n' + '─'.repeat(70));
  console.log(`Titulares ${APLICAR ? 'actualizados' : 'a actualizar'}: ${titularesActualizados}`);
  console.log(`Suplentes ${APLICAR ? 'actualizados' : 'a actualizar'}: ${suplentesActualizados}`);
  console.log(`Ya tenían dato (titular)   : ${yaTienianTitular}`);
  console.log(`Ya tenían dato (suplente)  : ${yaTienianSuplente}`);
  console.log('─'.repeat(70));

  if (dudosos.length > 0) {
    console.log(`\n⚠️  ${dudosos.length} caso(s) que conviene revisar a mano en el CMS:`);
    dudosos.forEach((d) => console.log(`   [${d.tipo}] ${d.nombre}  →  se asignó "${d.sexo}"`));
    console.log('\n   La heurística NO es infalible. Revisa estos nombres.');
  }

  console.log('\n' + '═'.repeat(70));
  if (!APLICAR) {
    console.log('ℹ️  SIMULACIÓN: no se escribió nada.');
    console.log('   Para aplicar:  node src/scripts/precargarSexo.js --aplicar');
  } else {
    console.log('🎉 Precarga completada.');
    console.log('   Revisa los casos dudosos en el CMS → Pleno Camaral.');
  }
  console.log('═'.repeat(70) + '\n');

  await mongoose.disconnect();
  process.exit(0);
};

run().catch(async (error) => {
  console.error('\n❌ ERROR:', error.message);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
