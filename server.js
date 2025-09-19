require('dotenv').config({ path: require('path').join(__dirname, '.env') });

const express = require('express');
const multer = require('multer');
const TelegramBot = require('node-telegram-bot-api');
const fs = require('fs');
const path = require('path');
const cors = require('cors');
const sharp = require('sharp');
const crypto = require('crypto');

const app = express();

// Config
console.log('='.repeat(60));
console.log('🔍 Cloud You File Manager');
console.log('Токен бота:', process.env.TELEGRAM_BOT_TOKEN ? '✅ УСТАНОВЛЕН' : '❌ ОТСУТСТВУЕТ');
console.log('='.repeat(60));

const PRD_URL = process.env.PRODUCT_URL

// Middleware
app.use(cors({
  origin: ['http://localhost:5173', 'http://localhost:3000', `${PRD_URL}`],
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
}));

app.options('*', cors());
app.use(express.json());


const uploadsDir = path.join(__dirname, 'uploads');
const imagesDir = path.join(uploadsDir, 'images');
const apkDir = path.join(uploadsDir, 'apk');


[uploadsDir, imagesDir, apkDir].forEach(dir => {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
    console.log(`📁 Создана папка: ${dir}`);
    try {
      fs.chmodSync(dir, 0o755);
    } catch (error) {
      console.log('⚠️ Не удалось установить права доступа:', error.message);
    }
  }
});


app.use('/uploads', express.static(uploadsDir));
app.use('/uploads/images', express.static(imagesDir));
app.use('/uploads/apk', express.static(apkDir));


class Database {
  constructor() {
    this.filePath = path.join(uploadsDir, 'cloudyou_db.json');
    this.data = { images: [], apk: null, settings: {} };
    this.load();
  }

  load() {
    try {
      if (fs.existsSync(this.filePath)) {
        const fileData = fs.readFileSync(this.filePath, 'utf8');
        this.data = JSON.parse(fileData);
        console.log('📊 База данных загружена');
      }
    } catch (error) {
      console.log('❌ Ошибка загрузки базы данных:', error.message);
    }
  }

  save() {
    try {
      fs.writeFileSync(this.filePath, JSON.stringify(this.data, null, 2));
    } catch (error) {
      console.log('❌ Ошибка сохранения базы данных:', error.message);
    }
  }

  addImage(image) {
    image.id = Date.now().toString();
    image.uploadDate = new Date().toISOString();
    this.data.images.unshift(image);
    this.save();
    return image;
  }

  updateImageName(imageId, newName) {
    const image = this.data.images.find(img => img.id === imageId);
    if (image) {
      image.originalName = newName;
      image.lastModified = new Date().toISOString();
      this.save();
      return image;
    }
    return null;
  }

  deleteImage(imageId) {
    const index = this.data.images.findIndex(img => img.id === imageId);
    if (index !== -1) {
      const deletedImage = this.data.images.splice(index, 1)[0];
      this.save();
      try {
        if (fs.existsSync(path.join(imagesDir, deletedImage.fileName))) {
          fs.unlinkSync(path.join(imagesDir, deletedImage.fileName));
        }
        if (fs.existsSync(path.join(imagesDir, deletedImage.thumbName))) {
          fs.unlinkSync(path.join(imagesDir, deletedImage.thumbName));
        }
      } catch (error) {
        console.log('⚠️ Ошибка удаления файлов:', error.message);
      }
      return deletedImage;
    }
    return null;
  }

  getImage(imageId) {
    return this.data.images.find(img => img.id === imageId);
  }

  getAllImages() {
    return this.data.images;
  }

  updateAPK(apkInfo) {
    this.data.apk = { ...apkInfo, updateDate: new Date().toISOString() };
    this.save();
    return this.data.apk;
  }

  getAPK() {
    return this.data.apk;
  }
}

const db = new Database();
let bot = null;
const userRenameStates = {};


async function safeSendMessage(chatId, text, options = {}) {
  try {
    return await bot.sendMessage(chatId, text, options);
  } catch (error) {
    console.error('❌ Ошибка отправки сообщения:', error.message);
    
    if (error.message.includes('inline keyboard') || error.message.includes('URL') || error.message.includes('button')) {
      try {
        console.log('⚠️ Проблема с клавиатурой, отправляем без нее');
        const cleanOptions = { ...options };
        delete cleanOptions.reply_markup;
        return await bot.sendMessage(chatId, text, cleanOptions);
      } catch (secondError) {
        console.error('❌ Вторая ошибка отправки:', secondError.message);
      }
    }
    
    if (error.message.includes('Markdown') || error.message.includes('parse')) {
      try {
        console.log('⚠️ Проблема с Markdown, отправляем без форматирования');
        const cleanOptions = { ...options };
        delete cleanOptions.parse_mode;
        const cleanText = text.replace(/\*/g, '').replace(/_/g, '').replace(/`/g, '');
        return await bot.sendMessage(chatId, cleanText, cleanOptions);
      } catch (secondError) {
        console.error('❌ Вторая ошибка отправки:', secondError.message);
      }
    }
    
    try {
      return await bot.sendMessage(chatId, 'Сообщение не может быть отображено. Пожалуйста, попробуйте еще раз.');
    } catch (finalError) {
      console.error('❌ Финальная ошибка отправки:', finalError.message);
    }
  }
}

async function safeEditMessageText(chatId, messageId, text, options = {}) {
  try {
    return await bot.editMessageText(text, {
      chat_id: chatId,
      message_id: messageId,
      ...options
    });
  } catch (error) {
    console.error('❌ Ошибка редактирования сообщения:', error.message);
    try {
      await safeSendMessage(chatId, text, options);
    } catch (sendError) {
      console.error('❌ Ошибка отправки нового сообщения:', sendError.message);
    }
  }
}


async function showMainMenu(chatId, editMessageId = null) {
  const imagesCount = db.getAllImages().length;
  const apkInfo = db.getAPK();
  
  const message = `🎯 *Cloud You File Manager*\n\n✨ *Добро пожаловать!*\n\n📊 *Статистика:*\n🖼️ Файлов: ${imagesCount}\n📱 APK: ${apkInfo ? '✅ Установлен' : '❌ Отсутствует'}\n\n*Что вы хотите сделать?*`;

  const keyboard = {
    reply_markup: {
      keyboard: [
        [{ text: '🖼️ Мои файлы' }, { text: '📊 Статистика' }],
        [{ text: '📦 Управление APK' }, { text: '❓ Помощь' }]
      ],
      resize_keyboard: true
    }
  };

  if (editMessageId) {
    await safeEditMessageText(chatId, editMessageId, message, { parse_mode: 'Markdown', ...keyboard });
  } else {
    await safeSendMessage(chatId, message, { parse_mode: 'Markdown', ...keyboard });
  }
}

async function sendHelpMessage(chatId) {
  const message = `❓ *Помощь по Cloud You Manager*\n\n*Как использовать:*\n📷 *Добавить файлы* - просто отправьте фото или документы боту\n📦 *Обновить APK* - отправьте APK файл\n✏️ *Переименовать* - используйте кнопку "✏️" в списке файлов\n🗑️ *Удалить файлы* - используйте кнопку "🗑️" в списке файлов\n\n*Команды:*\n/start - главное меню\n/files - управление файлами\n/stats - статистика\n/apk - информация о APK\n/help - эта справка\n\n⚡ *Все файлы автоматически становятся доступны на сайте!*`;

  await safeSendMessage(chatId, message, {
    parse_mode: 'Markdown',
    reply_markup: { inline_keyboard: [[
      { text: '📋 Главное меню', callback_data: 'main_menu' },
      { text: '🖼️ Посмотреть файлы', callback_data: 'view_files' }
    ]]}
  });
}

async function sendStats(chatId) {
  const images = db.getAllImages();
  const apkInfo = db.getAPK();
  const totalSize = images.reduce((sum, img) => sum + parseFloat(img.size || 0), 0);
  
  const message = `📈 *Статистика Cloud You*\n\n📊 *Общая статистика:*\n🖼️ Файлов: ${images.length} шт.\n💾 Общий размер: ${totalSize.toFixed(2)} MB\n📅 Последнее добавление: ${images.length > 0 ? new Date(images[0].uploadDate).toLocaleDateString('ru-RU') : 'нет данных'}\n\n📦 *APK статус:* ${apkInfo ? '✅ Установлен' : '❌ Отсутствует'}\n${apkInfo ? `🏷️ Версия: ${apkInfo.version}\n📏 Размер: ${apkInfo.size}\n🕐 Обновлен: ${new Date(apkInfo.updateDate).toLocaleDateString('ru-RU')}` : ''}`;

  await safeSendMessage(chatId, message, {
    parse_mode: 'Markdown',
    reply_markup: { inline_keyboard: [[
      { text: '🔄 Обновить', callback_data: 'refresh_files' },
      { text: '📋 Меню', callback_data: 'main_menu' },
      { text: '🖼️ Файлы', callback_data: 'view_files' }
    ]]}
  });
}

async function showFilesList(chatId, page = 0, editMessageId = null) {
  const images = db.getAllImages();
  const PAGE_SIZE = 5;
  const totalPages = Math.ceil(images.length / PAGE_SIZE);
  
  if (page < 0) page = 0;
  if (page >= totalPages && totalPages > 0) page = totalPages - 1;

  const pageImages = images.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
  let message = `📁 *Ваши файлы* (${images.length} шт.)\n\n`;
  
  if (pageImages.length === 0) {
    message += `📭 Нет загруженных файлов\n\nОтправьте фото или файлы боту чтобы добавить первые файлы!`;
  } else {
    pageImages.forEach((img, index) => {
      const num = page * PAGE_SIZE + index + 1;
      const modifiedText = img.lastModified ? `\n   ✏️ Изменен: ${new Date(img.lastModified).toLocaleDateString('ru-RU')}` : '';
      message += `${num}. ${img.originalName}\n   📏 ${img.size} MB • 📅 ${new Date(img.uploadDate).toLocaleDateString('ru-RU')}${modifiedText}\n\n`;
    });
    if (totalPages > 1) message += `📄 Страница ${page + 1} из ${totalPages}`;
  }

  const keyboard = { inline_keyboard: [] };
  pageImages.forEach(img => {
    keyboard.inline_keyboard.push([
      { text: '✏️ Переименовать', callback_data: `rename_${img.id}` },
      { text: '🗑️ Удалить', callback_data: `delete_${img.id}` }
    ]);
  });

  if (totalPages > 1) {
    const pagination = [];
    if (page > 0) pagination.push({ text: '⬅️ Назад', callback_data: `page_${page - 1}` });
    pagination.push({ text: `📄 ${page + 1}/${totalPages}`, callback_data: 'current_page' });
    if (page < totalPages - 1) pagination.push({ text: 'Вперед ➡️', callback_data: `page_${page + 1}` });
    if (pagination.length > 0) keyboard.inline_keyboard.push(pagination);
  }

  keyboard.inline_keyboard.push([
    { text: '🔄 Обновить', callback_data: 'refresh_files' },
    { text: '📋 Главное меню', callback_data: 'main_menu' },
    { text: '📤 Загрузить ещё', callback_data: 'upload_more' }
  ]);

  const options = { parse_mode: 'Markdown', reply_markup: keyboard, disable_web_page_preview: true };

  if (editMessageId) {
    await safeEditMessageText(chatId, editMessageId, message, options);
  } else {
    await safeSendMessage(chatId, message, options);
  }
}

async function askForNewName(chatId, imageId, messageId) {
  const image = db.getImage(imageId);
  if (!image) {
    await bot.answerCallbackQuery({ text: '❌ Файл не найден' });
    return;
  }
  userRenameStates[chatId] = imageId;
  const message = `✏️ *Переименование файла*\n\nТекущее название: *${image.originalName}*\n\nПожалуйста, отправьте новое название для этого файла:`;
  await safeSendMessage(chatId, message, {
    parse_mode: 'Markdown',
    reply_markup: { force_reply: true, selective: true }
  });
}

async function handleRenameFile(chatId, newName, imageId) {
  try {
    const image = db.updateImageName(imageId, newName);
    if (image) {
      await safeSendMessage(chatId, `✅ *Файл успешно переименован!*\n\nНовое название: *${image.originalName}*\n\nФайл готов к использования!`, {
        parse_mode: 'Markdown',
        reply_markup: { inline_keyboard: [[
          { text: '📋 К списку файлов', callback_data: 'page_0' },
          { text: '📋 Главное меню', callback_data: 'main_menu' }
        ]]}
      });
    } else {
      await safeSendMessage(chatId, '❌ *Ошибка переименования*\n\nФайл не найден', { parse_mode: 'Markdown' });
    }
  } catch (error) {
    console.error('Ошибка переименования:', error);
    await safeSendMessage(chatId, '❌ *Ошибка переименования*\n\nПопробуйте еще раз', { parse_mode: 'Markdown' });
  }
}

async function sendAPKInfo(chatId) {
  const apkInfo = db.getAPK();
  
  if (!apkInfo) {
    await safeSendMessage(chatId, '📦 *Управление APK*\n\n❌ APK файл отсутствует\n\nОтправьте APK файл боту для установки', {
      parse_mode: 'Markdown',
      reply_markup: { inline_keyboard: [[
        { text: '📤 Загрузить APK', callback_data: 'upload_apk' },
        { text: '📋 Главное меню', callback_data: 'main_menu' }
      ]]}
    });
    return;
  }

  const message = `📦 *Управление APK*\n\n✅ *APK установлен*\n\n🏷️ Версия: ${apkInfo.version}\n📏 Размер: ${apkInfo.size}\n🕐 Обновлен: ${new Date(apkInfo.updateDate).toLocaleDateString('ru-RU')}\n📊 MD5: ||${apkInfo.md5}||\n\n*Для скачивания APK используйте веб-интерфейс*`;

  await safeSendMessage(chatId, message, {
    parse_mode: 'Markdown',
    reply_markup: { inline_keyboard: [
      [{ text: '🔄 Обновить APK', callback_data: 'upload_apk' }],
      [{ text: '📋 Главное меню', callback_data: 'main_menu' }, { text: '🖼️ Мои файлы', callback_data: 'view_files' }]
    ]}
  });
}

async function handleAPKUpload(chatId, msg) {
  try {
    const progressMsg = await safeSendMessage(chatId, '⏳ *Загрузка APK...*\n\nПожалуйста, подождите...', { parse_mode: 'Markdown' });

    const fileId = msg.document.file_id;
    const fileInfo = await bot.getFile(fileId);
    const filePath = await bot.downloadFile(fileId, apkDir);
    const finalPath = path.join(apkDir, 'cloud-you-app.apk');
    
    if (fs.existsSync(finalPath)) fs.unlinkSync(finalPath);
    fs.renameSync(filePath, finalPath);

    const stats = fs.statSync(finalPath);
    const fileSize = (stats.size / (1024 * 1024)).toFixed(2);
    const version = `1.${(stats.mtime.getMonth() + 1).toString().padStart(2, '0')}.${stats.mtime.getDate().toString().padStart(2, '0')}`;
    
    const apkInfo = db.updateAPK({
      version: version,
      size: `${fileSize} MB`,
      fileName: 'cloud-you-app.apk',
      originalName: msg.document.file_name,
      md5: crypto.createHash('md5').update(fs.readFileSync(finalPath)).digest('hex')
    });

    await safeEditMessageText(chatId, progressMsg.message_id, `🎉 *APK успешно обновлен!*\n\n✨ *Новая версия установлена:*\n\n🏷️ Версия: ${apkInfo.version}\n📏 Размер: ${apkInfo.size}\n📅 Обновлено: ${new Date().toLocaleDateString('ru-RU')}\n\n⚡ Приложение готово к распространению!`, {
      parse_mode: 'Markdown',
      reply_markup: { inline_keyboard: [[
        { text: '📊 Статистика', callback_data: 'refresh_files' },
        { text: '📋 Меню', callback_data: 'main_menu' }
      ]]}
    });

  } catch (error) {
    console.error('❌ Ошибка загрузки APK:', error);
    await safeSendMessage(chatId, '❌ *Ошибка при загрузке APK файла*\n\nПопробуйте еще раз или обратитесь к разработчику', {
      parse_mode: 'Markdown',
      reply_markup: { inline_keyboard: [[{ text: '📋 Главное меню', callback_data: 'main_menu' }]]}
    });
  }
}

async function handleImageUpload(chatId, msg) {
  try {
    const progressMsg = await safeSendMessage(chatId, '⏳ *Обработка файла...*\n\nПожалуйста, подождите...', { parse_mode: 'Markdown' });

    const photo = msg.photo[msg.photo.length - 1];
    const fileInfo = await bot.getFile(photo.file_id);
    const fileUrl = `https://api.telegram.org/file/bot${process.env.TELEGRAM_BOT_TOKEN}/${fileInfo.file_path}`;
    
    const response = await fetch(fileUrl);
    const arrayBuffer = await response.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    
    const fileExtension = '.jpg';
    const fileName = `img-${Date.now()}${fileExtension}`;
    const filePath = path.join(imagesDir, fileName);
    fs.writeFileSync(filePath, buffer);

    const thumbName = `thumb-${fileName}`;
    const thumbPath = path.join(imagesDir, thumbName);
    try {
      await sharp(buffer).resize(500, 500, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 80 }).toFile(thumbPath);
    } catch (sharpError) {
      console.log('⚠️ Ошибка создания миниатюры:', sharpError.message);
      fs.copyFileSync(filePath, thumbPath);
    }

    const stats = fs.statSync(filePath);
    const fileSize = (stats.size / (1024 * 1024)).toFixed(2);

    const imageInfo = db.addImage({
      fileName: fileName,
      thumbName: thumbName,
      originalName: `Изображение-${Date.now()}.jpg`,
      size: fileSize,
      uploadedBy: 'telegram',
      telegramFileId: photo.file_id
    });

    await safeEditMessageText(chatId, progressMsg.message_id, `✅ *Файл успешно добавлен!*\n\n✨ *Детали файла:*\n\n🏷️ Название: ${imageInfo.originalName}\n📏 Размер: ${imageInfo.size} MB\n📁 Всего файлов: ${db.getAllImages().length}\n\n⚡ Файл теперь доступен на сайте!`, {
      parse_mode: 'Markdown',
      reply_markup: { inline_keyboard: [[
        { text: '📋 К списку файлов', callback_data: 'page_0' },
        { text: '📊 Статистика', callback_data: 'refresh_files' },
        { text: '📤 Загрузить ещё', callback_data: 'upload_more' }
      ]]}
    });

  } catch (error) {
    console.error('❌ Ошибка загрузки файла:', error);
    let errorMessage = '❌ *Ошибка при обработке файла*\n\nПопробуйте отправить другой файл';
    if (error.code === 'ENOENT') errorMessage = '❌ *Ошибка доступа к файлу*\n\nПроверьте права доступа к папке uploads';
    await safeSendMessage(chatId, errorMessage, {
      parse_mode: 'Markdown',
      reply_markup: { inline_keyboard: [[{ text: '📋 Главное меню', callback_data: 'main_menu' }]]}
    });
  }
}

async function deleteImage(chatId, imageId, messageId) {
  const image = db.getImage(imageId);
  if (!image) {
    await bot.answerCallbackQuery({ text: '❌ Файл не найден' });
    return;
  }

  const confirmMessage = `🗑️ *Подтвердите удаление*\n\nВы уверены что хотите удалить этот файл?\n\n🏷️ ${image.originalName}\n📏 ${image.size} MB\n📅 Загружен: ${new Date(image.uploadDate).toLocaleDateString('ru-RU')}\n\n*⚠️ Это действие нельзя отменить!*`;

  await safeEditMessageText(chatId, messageId, confirmMessage, {
    parse_mode: 'Markdown',
    reply_markup: { inline_keyboard: [[
      { text: '✅ Да, удалить', callback_data: `confirm_delete_${imageId}` },
      { text: '❌ Отмена', callback_data: `cancel_delete_${imageId}` }
    ]]}
  });
}

async function confirmDeleteImage(chatId, imageId, messageId) {
  const deletedImage = db.deleteImage(imageId);
  if (deletedImage) {
    await safeEditMessageText(chatId, messageId, `✅ *Файл удален!*\n\n🗑️ ${deletedImage.originalName} успешно удален\n📁 Осталось файлов: ${db.getAllImages().length}\n\nФайл больше не доступен на сайте.`, {
      parse_mode: 'Markdown',
      reply_markup: { inline_keyboard: [[
        { text: '📋 К списку файлов', callback_data: 'page_0' },
        { text: '📋 Главное меню', callback_data: 'main_menu' }
      ]]}
    });
  } else {
    await safeEditMessageText(chatId, messageId, '✅ *Готово*\n\nФайл не найден', { parse_mode: 'Markdown' });
  }
}

async function cancelDeleteImage(chatId, imageId, messageId) {
  await showFilesList(chatId, 0, messageId);
}


const initBot = async () => {
  if (!process.env.TELEGRAM_BOT_TOKEN) {
    console.log('❌ Токен бота не найден! Добавьте TELEGRAM_BOT_TOKEN в .env');
    process.exit(1);
  }

  try {
    console.log('🤖 Инициализация Telegram бота...');
    bot = new TelegramBot(process.env.TELEGRAM_BOT_TOKEN, {
      polling: { interval: 300, autoStart: true, params: { timeout: 10, allowed_updates: ['message', 'callback_query'] } },
      request: { timeout: 15000 }
    });


    bot.onText(/\/start/, async (msg) => await showMainMenu(msg.chat.id));
    bot.onText(/\/help/, async (msg) => await sendHelpMessage(msg.chat.id));
    bot.onText(/\/stats/, async (msg) => await sendStats(msg.chat.id));
    bot.onText(/\/files/, async (msg) => await showFilesList(msg.chat.id, 0));
    bot.onText(/\/apk/, async (msg) => await sendAPKInfo(msg.chat.id));

 
    bot.onText(/📋 Главное меню/, async (msg) => await showMainMenu(msg.chat.id));
    bot.onText(/🖼️ Мои файлы/, async (msg) => await showFilesList(msg.chat.id, 0));
    bot.onText(/📊 Статистика/, async (msg) => await sendStats(msg.chat.id));
    bot.onText(/📦 Управление APK/, async (msg) => await sendAPKInfo(msg.chat.id));
    bot.onText(/❓ Помощь/, async (msg) => await sendHelpMessage(msg.chat.id));

    // Обработка callback запросов
    bot.on('callback_query', async (callbackQuery) => {
      const chatId = callbackQuery.message.chat.id;
      const data = callbackQuery.data;
      const messageId = callbackQuery.message.message_id;

      try {
        if (data.startsWith('delete_')) await deleteImage(chatId, data.split('_')[1], messageId);
        else if (data.startsWith('confirm_delete_')) await confirmDeleteImage(chatId, data.split('_')[2], messageId);
        else if (data.startsWith('cancel_delete_')) await cancelDeleteImage(chatId, data.split('_')[2], messageId);
        else if (data.startsWith('rename_')) await askForNewName(chatId, data.split('_')[1], messageId);
        else if (data.startsWith('page_')) await showFilesList(chatId, parseInt(data.split('_')[1]), messageId);
        else if (data === 'main_menu') await showMainMenu(chatId, messageId);
        else if (data === 'refresh_files') await showFilesList(chatId, 0, messageId);
        else if (data === 'upload_apk') await safeSendMessage(chatId, '📦 Отправьте APK файл для обновления');
        else if (data === 'view_files') await showFilesList(chatId, 0);

        await bot.answerCallbackQuery(callbackQuery.id);
      } catch (error) {
        console.error('❌ Ошибка обработки callback:', error);
        await bot.answerCallbackQuery(callbackQuery.id, { text: '❌ Ошибка обработки' });
      }
    });


    bot.on('document', async (msg) => {
      const chatId = msg.chat.id;
      const fileName = msg.document.file_name;
      if (fileName.toLowerCase().endsWith('.apk')) {
        await handleAPKUpload(chatId, msg);
      } else {
        await safeSendMessage(chatId, '❌ Пожалуйста, отправьте только APK файлы', {
          reply_markup: { inline_keyboard: [[{ text: '📋 Главное меню', callback_data: 'main_menu' }]]}
        });
      }
    });

 
    bot.on('photo', async (msg) => await handleImageUpload(msg.chat.id, msg));


    bot.on('message', async (msg) => {
      const chatId = msg.chat.id;
      if (msg.text && !msg.text.startsWith('/')) {
        if (userRenameStates[chatId]) {
          await handleRenameFile(chatId, msg.text, userRenameStates[chatId]);
          delete userRenameStates[chatId];
          return;
        }
        await safeSendMessage(chatId, '👋 Используйте кнопки меню для управления файлами', {
          reply_markup: { keyboard: [[{ text: '📋 Главное меню' }]], resize_keyboard: true }
        });
      }
    });

    console.log('✅ Telegram бот успешно запущен!');
    console.log('📱 Бот готов к работе! Отправьте /start в Telegram');

  } catch (error) {
    console.error('❌ Критическая ошибка инициализации бота:', error);
    process.exit(1);
  }
};


app.get('/api/images', (req, res) => res.json(db.getAllImages()));
app.get('/api/images/:id', (req, res) => {
  const image = db.getImage(req.params.id);
  image ? res.json(image) : res.status(404).json({ error: 'Удален' });
});
app.post('/api/images/:id/rename', express.json(), (req, res) => {
  const image = db.updateImageName(req.params.id, req.body.newName);
  image ? res.json(image) : res.status(404).json({ error: 'Файл не найден' });
});


app.get('/api/download-apk', (req, res) => {
  const apkPath = path.join(apkDir, 'cloud-you-app.apk');
  
  console.log('Запрос на скачивание APK:', apkPath);
  console.log('Файл существует:', fs.existsSync(apkPath));
  
  if (!fs.existsSync(apkPath)) {
    console.log('APK файл не найден!');
    return res.status(404).json({ error: 'APK файл не найден' });
  }

  try {
    const stats = fs.statSync(apkPath);
    console.log('Размер файла:', stats.size, 'байт');
    
   
    res.setHeader('Content-Disposition', 'attachment; filename="cloud-you-app.apk"');
    res.setHeader('Content-Type', 'application/vnd.android.package-archive');
    res.setHeader('Content-Length', stats.size);
    
  
    const fileStream = fs.createReadStream(apkPath);
    fileStream.pipe(res);
    
    fileStream.on('error', (error) => {
      console.error('Ошибка при чтении файла:', error);
      res.status(500).json({ error: 'Ошибка при чтении файла' });
    });
    
  } catch (error) {
    console.error('Ошибка при обработке файла:', error);
    res.status(500).json({ error: 'Ошибка сервера' });
  }
});

app.get('/api/apk-info', (req, res) => {
  const apkInfo = db.getAPK();
  if (apkInfo) {
    res.json({
      ...apkInfo,
      exists: true,
      downloadUrl: '/api/download-apk'
    });
  } else {
    res.json({ error: 'APK файл не найден', exists: false });
  }
});


async function startServer() {
  try {
    const PORT = process.env.PORT || 3001;
    await initBot();
    app.listen(PORT, () => {
      console.log('='.repeat(60));
      console.log(`🚀 Сервер запущен на порту ${PORT}`);
      console.log(`📥 Скачать APK: http://localhost:${PORT}/api/download-apk`);
      console.log(`📁 API файлов: http://localhost:${PORT}/api/images`);
      console.log('='.repeat(60));
      const apkInfo = db.getAPK();
      const images = db.getAllImages();
      if (apkInfo) console.log(`📦 Текущий APK: ${apkInfo.version} (${apkInfo.size})`);
      console.log(`📁 Файлов в базе: ${images.length} шт.`);
      console.log('🤖 Бот готов к работе! Отправьте /start в Telegram');
    });
  } catch (error) {
    console.error('❌ Ошибка запуска сервера:', error);
    process.exit(1);
  }
}

startServer();

process.on('SIGINT', () => {
  console.log('\n🛑 Остановка сервера...');
  if (bot) bot.stopPolling();
  process.exit(0);
});