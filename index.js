import puppeteer from 'puppeteer';
import fs from 'fs/promises';
import path from 'path';
import hbs from 'handlebars';

// ============================================================================
// CONFIGURATION
// ============================================================================

const CONFIG = {
    urls: {
        login: 'https://www.aliexpress.com/p/ug-login-page/login.html',
        orders: 'https://www.aliexpress.com/p/order/index.html'
    },
    selectors: {
        tabsNavItem: '.comet-tabs-nav-item',
        orderItem: '.order-item',
        loadMoreButton: '[data-pl="order_more"] > button',
        orderTitle: '.order-item-content-info-name',
        orderPrice: '.order-item-content-opt-price-total .notranslate',
        orderTrackingLink: '.order-item-btns a',
        trackingNumber: '[class^="logistic-info-v2--mailNoValue"]'
    },
    timeouts: {
        navigation: 60000,
        selector: 30000,
        afterClick: 2000
    },
    paths: {
        results: 'results',
        tracker: 'tracker.json',
        grouped: 'grouped.json',
        images: 'images',
        template: 'template.hbs'
    }
};

// ============================================================================
// UTILITIES
// ============================================================================

/**
 * Sanitizes a string to be safe for use as a filename or directory name
 * Prevents path traversal attacks
 * @param {string} filename - The filename to sanitize
 * @returns {string} Sanitized filename
 */
const sanitizeFilename = (filename) => {
    if (!filename || typeof filename !== 'string') {
        return 'invalid';
    }
    // Remove path separators and other dangerous characters
    return filename
        .replace(/[/\\?%*:|"<>\.]/g, '-')
        .replace(/^-+|-+$/g, '')
        .substring(0, 255) || 'invalid';
};

/**
 * Parses a price string and returns a number
 * @param {string} priceStr - Price string (e.g., "$12.99", "€10,50")
 * @returns {number} Parsed price or 0 if invalid
 */
const parsePrice = (priceStr) => {
    if (!priceStr || typeof priceStr !== 'string') {
        return 0;
    }
    const priceNumber = Number.parseFloat(priceStr.replace(/[^0-9.-]+/g, ''));
    return isNaN(priceNumber) ? 0 : priceNumber;
};

/**
 * Loads JSON from file or creates it using a factory function
 * @param {string} filepath - Path to JSON file
 * @param {*} defaultValue - Default value if file doesn't exist
 * @param {Function} [createFn] - Optional async function to create the value
 * @returns {Promise<*>} The loaded or created value
 */
const loadOrCreateJSON = async (filepath, defaultValue, createFn = null) => {
    try {
        const data = await fs.readFile(filepath, 'utf-8');
        const parsed = JSON.parse(data);

        // Validate it's the expected type
        if (Array.isArray(defaultValue) && !Array.isArray(parsed)) {
            throw new Error('Expected array but got object');
        }

        console.log(`Loaded existing data from ${filepath}`);
        return parsed;
    } catch (error) {
        console.log(`No existing data found at ${filepath}, creating new...`);

        if (createFn) {
            const value = await createFn();
            await fs.mkdir(path.dirname(filepath), { recursive: true });
            await fs.writeFile(filepath, JSON.stringify(value, null, 2));
            console.log(`Saved new data to ${filepath}`);
            return value;
        }

        return defaultValue;
    }
};

/**
 * Waits for a promise with timeout
 * @param {Promise} promise - Promise to wait for
 * @param {number} ms - Timeout in milliseconds
 * @returns {Promise} Resolves with promise result or rejects on timeout
 */
const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Logs progress for long-running operations
 * @param {number} current - Current item number
 * @param {number} total - Total items
 * @param {string} operation - Operation description
 */
const logProgress = (current, total, operation) => {
    console.log(`[${current}/${total}] ${operation}`);
};

// ============================================================================
// CORE FUNCTIONS
// ============================================================================

/**
 * Handles user login to AliExpress
 * @param {puppeteer.Browser} browser - Puppeteer browser instance
 * @returns {Promise<puppeteer.Page>} The logged-in page
 */
const loginToAliExpress = async (browser) => {
    const page = await browser.newPage();

    console.log('Navigating to AliExpress login page...');
    await page.goto(CONFIG.urls.login, {
        waitUntil: 'domcontentloaded',
        timeout: CONFIG.timeouts.navigation
    });

    console.log('Please login to your AliExpress account. Press Enter to continue after logging in...');

    let rawModeSet = false;
    try {
        process.stdin.setRawMode(true);
        rawModeSet = true;

        await new Promise(resolve => {
            process.stdin.once('data', () => {
                resolve();
            });
        });
    } finally {
        if (rawModeSet) {
            process.stdin.setRawMode(false);
        }
    }

    return page;
};

/**
 * Scrapes all shipped orders from AliExpress
 * @param {puppeteer.Page} page - Puppeteer page instance
 * @returns {Promise<Array>} Array of order objects
 */
const scrapeOrders = async (page) => {
    console.log('Navigating to AliExpress orders page...');
    await page.goto(CONFIG.urls.orders, {
        waitUntil: 'networkidle2',
        timeout: CONFIG.timeouts.navigation
    });

    // Wait for tabs to load
    console.log('Looking for Shipped tab...');
    await page.waitForSelector(CONFIG.selectors.tabsNavItem, {
        timeout: CONFIG.timeouts.selector
    });

    // Click on "Shipped" tab
    const shippedTab = await page.evaluateHandle((selector) => {
        const tabs = Array.from(document.querySelectorAll(selector));
        return tabs.find(tab => tab.textContent.includes('Shipped'));
    }, CONFIG.selectors.tabsNavItem);

    if (shippedTab) {
        console.log('Clicking Shipped tab...');
        await shippedTab.click();
        await delay(CONFIG.timeouts.afterClick);
    }

    // Load all orders by clicking "Load More"
    console.log('Loading all orders...');
    let clickCount = 0;
    while (true) {
        try {
            const loadMoreButton = await page.$(CONFIG.selectors.loadMoreButton);

            if (!loadMoreButton) {
                console.log('No more "Load More" button found');
                break;
            }

            const isDisabled = await page.evaluate(btn => {
                return btn.disabled || btn.classList.contains('disabled');
            }, loadMoreButton);

            if (isDisabled) {
                console.log('Load More button is disabled');
                break;
            }

            console.log(`Clicking Load More (${++clickCount})...`);
            await loadMoreButton.click();

            // Wait for network to settle after clicking
            await page.waitForNetworkIdle({ timeout: 5000 }).catch(() => {
                // If network doesn't settle, just use a delay
                return delay(CONFIG.timeouts.afterClick);
            });
        } catch (error) {
            console.log('No more orders to load');
            break;
        }
    }

    // Extract order data
    console.log('Extracting order data...');
    const result = [];
    const orderCount = await page.$$eval(
        CONFIG.selectors.orderItem,
        els => els.length
    );

    // Ensure images directory exists once
    await fs.mkdir(path.join(process.cwd(), CONFIG.paths.results, CONFIG.paths.images), {
        recursive: true
    });

    for (let i = 0; i < orderCount; i++) {
        logProgress(i + 1, orderCount, 'Extracting order');

        const orderElement = await page.$(
            `${CONFIG.selectors.orderItem}:nth-of-type(${i + 1})`
        );

        if (!orderElement) continue;

        // Extract data from DOM
        const rawData = await orderElement.evaluate((el, selectors) => {
            const title = el.querySelector(selectors.orderTitle)
                ?.textContent.trim() ?? 'UNKNOWN';

            const price = el.querySelector(selectors.orderPrice)
                ?.textContent.trim() ?? '0';

            const tracking = el.querySelector(selectors.orderTrackingLink)?.href || null;

            return { title, price, tracking };
        }, CONFIG.selectors);

        const orderId = rawData.tracking
            ? new URL(rawData.tracking).searchParams.get('tradeOrderId')
            : null;

        // Take screenshot
        await orderElement.scrollIntoViewIfNeeded();
        await orderElement.screenshot({
            path: path.join(
                process.cwd(),
                CONFIG.paths.results,
                CONFIG.paths.images,
                `${orderId ?? `order-${i}`}.png`
            ),
        });

        await orderElement.dispose();
        result.push({ id: orderId, ...rawData });
    }

    console.log(`Extracted ${result.length} orders`);
    return result;
};

/**
 * Extracts tracking numbers from order tracking pages
 * @param {puppeteer.Browser} browser - Puppeteer browser instance
 * @param {Array} orders - Array of order objects
 * @returns {Promise<Array>} Orders with tracking numbers added
 */
const extractTrackingNumbers = async (browser, orders) => {
    const ordersWithTracking = orders.filter(order => order.tracking);
    console.log(`Extracting tracking numbers for ${ordersWithTracking.length} orders...`);

    for (let i = 0; i < ordersWithTracking.length; i++) {
        const item = ordersWithTracking[i];
        logProgress(i + 1, ordersWithTracking.length, `Extracting tracking for: ${item.title.substring(0, 40)}...`);

        let trackingPage = null;
        try {
            trackingPage = await browser.newPage();
            await trackingPage.goto(item.tracking, {
                waitUntil: 'networkidle2',
                timeout: CONFIG.timeouts.navigation
            });

            const number = await trackingPage.evaluate((selector) => {
                const element = document.querySelector(selector);
                if (!element) throw new Error('Tracking number element not found');
                return element.textContent.trim();
            }, CONFIG.selectors.trackingNumber);

            item.trackingNumber = number;
        } catch (error) {
            console.log(`  ⚠ Could not extract tracking number: ${error.message}`);
            item.trackingNumber = null;
        } finally {
            if (trackingPage) {
                await trackingPage.close();
            }
        }
    }

    return orders;
};

/**
 * Groups orders by tracking number
 * @param {Array} orders - Array of order objects
 * @returns {Object} Orders grouped by tracking number
 */
const groupOrdersByTracking = (orders) => {
    console.log('Grouping orders by tracking number...');

    return orders.reduce((acc, order) => {
        const tracking = order.trackingNumber || 'no-tracking';
        if (!acc[tracking]) {
            acc[tracking] = [];
        }
        acc[tracking].push(order);
        return acc;
    }, {});
};

/**
 * Generates output files for each tracking number
 * @param {Object} groupedOrders - Orders grouped by tracking number
 */
const generateOutputFiles = async (groupedOrders) => {
    const trackingNumbers = Object.keys(groupedOrders);
    console.log(`Generating output files for ${trackingNumbers.length} tracking numbers...`);
    const c = await fs.readFile(path.join(process.cwd(), CONFIG.paths.template), 'utf-8');
    const template = hbs.compile(c);
    for (let i = 0; i < trackingNumbers.length; i++) {
        const tracking = trackingNumbers[i];
        const orders = groupedOrders[tracking];

        logProgress(i + 1, trackingNumbers.length, `Processing tracking: ${tracking}`);
        let currency = '';
        // Calculate total price
        const totalPrice = orders.reduce((sum, order) => {
            if (!currency) {
                // fiond the currency symbol from the first order price
                const match = order.price.match(/[^0-9.,\s]+/);
                currency = match ? match[0] : '';
            }
            return sum + parsePrice(order.price);
        }, 0);

        const summary = {
            tracking,
            totalPrice,
            orders
        };

        // Sanitize tracking number for filesystem safety
        const safeTracking = sanitizeFilename(tracking);
        const trackingDir = path.join(process.cwd(), CONFIG.paths.results, safeTracking);

        // Create tracking directory
        await fs.mkdir(trackingDir, { recursive: true });

        // Save summary JSON
        const summaryFilePath = path.join(trackingDir, 'result.json');
        await fs.writeFile(summaryFilePath, JSON.stringify(summary, null, 2));

        // Copy order images
        for (const order of orders) {
            if (!order.id) continue;

            const srcImagePath = path.join(
                process.cwd(),
                CONFIG.paths.results,
                CONFIG.paths.images,
                `${order.id}.png`
            );
            const destImagePath = path.join(trackingDir, `${order.id}.png`);

            try {
                await fs.copyFile(srcImagePath, destImagePath);
            } catch (error) {
                console.log(`  ⚠ Could not copy image for order ${order.id}: ${error.message}`);
            }
        }



        // Generate customs declaration file
        const parsed = template({
            trackingNumber: tracking,
            orders: orders.map(order => `${order.title} (${order.price})`),
            total: `${currency} ${totalPrice.toFixed(2)}`
        });
        const customsFilePath = path.join(trackingDir, 'customs.txt');
        await fs.writeFile(customsFilePath, parsed);
    }

    console.log('✓ All output files generated successfully');
};

// ============================================================================
// MAIN
// ============================================================================

async function main() {
    const browser = await puppeteer.launch({
        headless: false,
        defaultViewport: null,
        args: [
            '--disable-notifications',
            '--disable-infobars',
            '--no-sandbox',
            '--disable-setuid-sandbox',
            '--start-maximized'
        ]
    });

    try {
        // Step 1: Login
        await loginToAliExpress(browser);

        // Step 2: Load or scrape orders
        const trackerFile = path.join(process.cwd(), CONFIG.paths.results, CONFIG.paths.tracker);
        const orders = await loadOrCreateJSON(
            trackerFile,
            [],
            async () => {
                const page = await browser.newPage();
                const scrapedOrders = await scrapeOrders(page);
                await page.close();
                return scrapedOrders;
            }
        );

        if (orders.length === 0) {
            console.log('No orders found. Exiting...');
            return;
        }

        console.log(`\nProcessing ${orders.length} orders...\n`);

        // Step 3: Extract tracking numbers or load from cache
        const groupedFile = path.join(process.cwd(), CONFIG.paths.results, CONFIG.paths.grouped);
        const groupedOrders = await loadOrCreateJSON(
            groupedFile,
            {},
            async () => {
                const ordersWithTracking = await extractTrackingNumbers(browser, orders);
                return groupOrdersByTracking(ordersWithTracking);
            }
        );

        // Step 4: Generate output files
        await generateOutputFiles(groupedOrders);

        console.log('\n✓ Processing complete!');
    } catch (error) {
        console.error('✗ Error during processing:', error);
        throw error;
    } finally {
        await browser.close();
    }
}

main().catch(error => {
    console.error('Fatal error:', error);
    process.exit(1);
});
