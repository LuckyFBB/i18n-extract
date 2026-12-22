import * as path from 'path';
import * as fs from 'fs';
import _ from 'lodash';
import { parse, ParserOptions } from '@babel/parser';
import babelTraverse, { type NodePath } from '@babel/traverse';
import * as babelTypes from '@babel/types';
import generate from '@babel/generator';

import {
    generateLocaleKey,
    getFilteredFiles,
    getObjectLeafCount,
    getProjectConfig,
    getSubDirectories,
    parseLocaleModule,
    pruneEmptyAncestors,
    success,
    updateLocaleContent,
} from '../utils';

const {
    importStatement,
    type,
    localeDir,
    extractDir,
    excludeDir,
    excludeFile,
} = getProjectConfig();

const importVariable = importStatement
    .replace(/^import\s+|\s+from\s+/g, ',')
    .split(',')?.[1];

// Follow stable bindings in their declaration scope, including chained aliases.
const resolveI18nPath = (
    path: NodePath<babelTypes.Node | null | undefined>,
    seen = new Set<babelTypes.Node>(),
): string[] | undefined => {
    if (path.isMemberExpression()) {
        const { property, computed } = path.node;
        const key = computed
            ? babelTypes.isStringLiteral(property) && property.value
            : babelTypes.isIdentifier(property) && property.name;
        if (!key) return;
        const segments = resolveI18nPath(path.get('object'), seen);
        if (segments) segments.push(key);
        return segments;
    }

    if (!path.isIdentifier()) return;
    const binding = path.scope.getBinding(path.node.name);
    if (!binding) return;
    if (
        binding.path.isImportDefaultSpecifier() &&
        path.node.name === importVariable
    ) {
        return [];
    }

    const declaration = binding.path;
    if (
        !binding.constant ||
        !declaration.isVariableDeclarator() ||
        !babelTypes.isIdentifier(declaration.node.id) ||
        seen.has(declaration.node)
    ) {
        return;
    }
    seen.add(declaration.node);
    return resolveI18nPath(declaration.get('init'), seen);
};

const extractI18nFromScript = (
    fileName: string,
    extractMap: Record<string, any>,
) => {
    const sourceCode = fs.readFileSync(fileName, 'utf-8');
    const plugins: ParserOptions['plugins'] = [
        'decorators-legacy',
        'typescript',
    ];
    if (fileName.endsWith('jsx') || fileName.endsWith('tsx')) {
        plugins.push('jsx');
    }
    const ast = parse(sourceCode, {
        sourceType: 'module',
        plugins,
    });

    const fileKey = generateLocaleKey(fileName);
    const currObj = _.get(extractMap, fileKey);
    if (!currObj) return 0;
    const keySet = new Set<string>();
    let removeI18N = false;

    babelTraverse(ast, {
        Program: {
            enter(path) {
                const hasImport = path.node.body.some((node) => {
                    if (babelTypes.isImportDeclaration(node)) {
                        return node.specifiers.some(
                            (spec) =>
                                babelTypes.isImportDefaultSpecifier(spec) &&
                                spec.local.name === importVariable,
                        );
                    }
                    return false;
                });
                if (!hasImport) {
                    path.stop();
                }
            },
            exit(path) {
                removeI18N =
                    !path.scope.getBinding(importVariable)?.referenced &&
                    keySet.size === 0 &&
                    keySet.size !== Object.keys(currObj).length;
                if (removeI18N) {
                    path.node.body = path.node.body.filter((node) => {
                        if (babelTypes.isImportDeclaration(node)) {
                            return !node.specifiers.some(
                                (spec) =>
                                    babelTypes.isImportDefaultSpecifier(spec) &&
                                    spec.local.name === importVariable,
                            );
                        }
                        return true;
                    });
                }
            },
        },
        MemberExpression(path) {
            const segments = resolveI18nPath(path);
            if (!segments?.length) return;

            // Only collect the key under this file's namespace.
            const key = segments.pop();
            if (key && segments.join('.') === fileKey) {
                keySet.add(key);
                path.skip();
            }
        },
    });

    Object.keys(currObj).forEach((key) => {
        if (!keySet.has(key)) {
            delete currObj[key];
        }
    });

    if (_.isEmpty(currObj)) {
        pruneEmptyAncestors(extractMap, fileKey);
    } else {
        _.set(extractMap, fileKey, currObj);
    }

    if (removeI18N) {
        const { code } = generate(ast, {
            retainLines: true,
            comments: true,
        });
        fs.writeFileSync(fileName, code);
    }
};

const extractI18nByFileType = (
    fileName: string,
    extractMap: Record<string, any>,
) => {
    if (['.js', '.ts', '.jsx', '.tsx'].some((ext) => fileName.endsWith(ext))) {
        extractI18nFromScript(fileName, extractMap);
    }
};

export const runClear = async (): Promise<{ removedCount: number }> => {
    const allFiles = getFilteredFiles(extractDir, excludeDir, excludeFile);
    const subDirs = await getSubDirectories(localeDir);

    let totalRemoved = 0;
    await Promise.all(
        subDirs.map(async (lang) => {
            const filePath = path.join(localeDir, `${lang}/index.${type}`);
            const extractMap = await parseLocaleModule(filePath);
            const newExtractMap: Record<string, any> = {};
            allFiles
                .filter((file) => _.has(extractMap, generateLocaleKey(file)))
                .forEach((file) => {
                    const fileKey = generateLocaleKey(file);
                    _.set(
                        newExtractMap,
                        fileKey,
                        _.cloneDeep(_.get(extractMap, fileKey)),
                    );
                    try {
                        extractI18nByFileType(file, newExtractMap);
                    } catch (error: any) {
                        updateLocaleContent(newExtractMap, filePath);
                        throw new Error(
                            `${filePath} 移除文案失败, ${error.message}`,
                        );
                    }
                });
            const amount =
                getObjectLeafCount(extractMap) -
                getObjectLeafCount(newExtractMap);
            success(`${filePath} 共移除${amount}个文案！`);
            updateLocaleContent(newExtractMap, filePath);
            totalRemoved += amount;
        }),
    );

    return { removedCount: totalRemoved };
};

const clear = async () => {
    await runClear();
};

export default clear;
